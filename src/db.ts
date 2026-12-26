import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup as copySqlite, constants, DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  checkStorage, discardDatabase, pruneBackups, publishBackup, replaceDatabase, requireBackupFile, stagingFiles,
  storage, storagePaths, type BackupKind, type Storage,
} from './storage.ts';
import { matchKey, readVocabulary, type VocabularyFile } from './vocabulary.ts';
import { watchSpoolStatus } from './watch-spool.ts';

type Migration = { version: number; name: string; sha256: string; sql: string };

const migrationDirectory = new URL('../migrations/', import.meta.url);
const starter = new URL('../vocabulary/starter.json', import.meta.url);
const recordTables = ['event', 'observation', 'intake', 'food', 'context_item', 'change_log'];

function migrations(): Migration[] {
  const files: Migration[] = [];
  for (const name of readdirSync(migrationDirectory).sort()) {
    if (!name.endsWith('.sql')) continue;
    const match = /^([0-9]{4})_.+\.sql$/.exec(name);
    if (!match) throw new Error(`Invalid migration filename: ${name}`);
    const version = Number(match[1]);
    if (version === files.at(-1)?.version) throw new Error(`Duplicate migration version: ${version}`);
    const bytes = readFileSync(join(fileURLToPath(migrationDirectory), name));
    files.push({ version, name, sha256: createHash('sha256').update(bytes).digest('hex'), sql: bytes.toString('utf8') });
  }
  if (files.length === 0) throw new Error('No schema migrations found');
  return files;
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function withDatabase<T>(path: string, use: (db: DatabaseSync) => T): T {
  const db = openDatabase(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

export function enableWal(db: DatabaseSync): void {
  if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
    throw new Error('Could not enable WAL on the live database');
  }
}

function hasHistory(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migration'").get() !== undefined;
}

function refuseNewer(db: DatabaseSync, files: Migration[]): void {
  const latest = files.at(-1)?.version;
  const applied = db.prepare('SELECT version FROM schema_migration ORDER BY version DESC LIMIT 1').get()?.version;
  if (typeof applied === 'number' && latest !== undefined && applied > latest) {
    throw new Error(`Database was migrated by newer code (version ${applied}, expected at most ${latest})`);
  }
}

function pendingMigrations(db: DatabaseSync, files: Migration[], mismatch?: (message: string) => void): Migration[] {
  if (!hasHistory(db)) throw new Error('Database has no health-hub migration history');
  refuseNewer(db, files);
  const applied = db.prepare('SELECT version, name, sha256 FROM schema_migration ORDER BY version').all();
  if (applied.length === 0) throw new Error('Database has no applied health-hub migrations');
  for (const [index, row] of applied.entries()) {
    const file = files[index];
    const message = `Applied migration ${row.name} does not match the repository filename or checksum`;
    if (!file || row.version !== file.version) throw new Error(message);
    if (row.name !== file.name || row.sha256 !== file.sha256) {
      if (!mismatch) throw new Error(message);
      mismatch(message);
    }
  }
  return files.slice(applied.length);
}

function requireDatabase(paths: Storage): void {
  if (!lstatSync(paths.database, { throwIfNoEntry: false })) {
    throw new Error(`No database at ${paths.database}. Run hh init or hh restore first.`);
  }
}

function withLiveDatabase<T>(paths: Storage, use: (db: DatabaseSync) => T): T {
  requireDatabase(paths);
  return withDatabase(paths.database, use);
}

export function checkAuthArchive(): void {
  withLiveDatabase(storage(), db => refuseNewer(db, migrations()));
}

export function openServiceDatabase(): ServiceDatabase {
  process.umask(0o077);
  const paths = storage();
  requireDatabase(paths);
  const db = openDatabase(paths.database);
  try {
    const pending = pendingMigrations(db, migrations());
    if (pending.length > 0) throw new Error('Pending migrations. Run hh migrate before starting the service or importing.');
    enableWal(db);
    return new ServiceDatabase(db, paths);
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction<T>(db: DatabaseSync, run: () => T, dryRun = false, mode: 'write' | 'read' = 'write'): T {
  db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function foreignKeyCheck(db: DatabaseSync): void {
  const violation = db.prepare('PRAGMA foreign_key_check').get();
  if (violation) throw new Error(`foreign_key_check failed in ${violation.table} (row ${violation.rowid})`);
}

function sqliteIntegrityCheck(db: DatabaseSync): void {
  const results = db.prepare('PRAGMA integrity_check').all();
  if (results.length !== 1 || results[0]?.integrity_check !== 'ok') {
    throw new Error(`integrity_check failed: ${results.map(row => row.integrity_check).join(', ')}`);
  }
}

function integrityChecks(db: DatabaseSync): void {
  sqliteIntegrityCheck(db);
  foreignKeyCheck(db);
}

function applyMigration(db: DatabaseSync, file: Migration): void {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    transaction(db, () => {
      let forbidden: string | undefined;
      db.setAuthorizer((action, argument) => {
        if (action === constants.SQLITE_TRANSACTION || action === constants.SQLITE_SAVEPOINT) {
          forbidden = `transaction statement ${argument}`;
        } else if (action === constants.SQLITE_PRAGMA && argument?.toLowerCase() === 'foreign_keys') {
          forbidden = 'PRAGMA foreign_keys';
        }
        return forbidden ? constants.SQLITE_DENY : constants.SQLITE_OK;
      });
      try {
        db.exec(file.sql);
      } catch (error) {
        const detail = forbidden ? `contains forbidden ${forbidden}` : String(error);
        throw new Error(`Migration ${file.name}: ${detail}`, { cause: error });
      } finally {
        db.setAuthorizer(null);
      }

      foreignKeyCheck(db);
      db.prepare('INSERT INTO schema_migration (version, name, sha256, applied_at) VALUES (?, ?, ?, ?)')
        .run(file.version, file.name, file.sha256, new Date().toISOString());
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

const invariants = [
  ['live observation under a deleted event', `
    SELECT o.id FROM observation o JOIN event e ON e.id = o.event_id
    WHERE o.deleted_at IS NULL AND e.deleted_at IS NOT NULL`],
  ['live intake under a deleted meal', `
    SELECT i.id FROM intake i JOIN event e ON e.id = i.meal_event_id
    WHERE i.deleted_at IS NULL AND e.deleted_at IS NOT NULL`],
  ['observation day inconsistent with its parent', `
    SELECT id FROM observation WHERE (event_id IS NULL) <> (day IS NOT NULL)`],
  ['intake parent is not a meal', `
    SELECT i.id FROM intake i JOIN event e ON e.id = i.meal_event_id
    JOIN event_kind k ON k.id = e.kind_id WHERE k.key <> 'meal'`],
  ['cycle in the ingredient graph', `
    WITH RECURSIVE reach(recipe, ingredient) AS (
      SELECT recipe_id, food_id FROM recipe_ingredient
      UNION
      SELECT reach.recipe, i.food_id FROM reach JOIN recipe_ingredient i ON i.recipe_id = reach.ingredient
    )
    SELECT recipe FROM reach WHERE recipe = ingredient`],
  ['duplicate vocabulary match key', `
    SELECT match_key FROM (
      SELECT key AS match_key FROM metric
      UNION ALL SELECT key FROM event_kind
      UNION ALL SELECT alias_key FROM alias
    )
    GROUP BY match_key HAVING count(*) > 1`],
] as const;

function checkInvariants(db: DatabaseSync): void {
  for (const [description, query] of invariants) {
    if (db.prepare(query).get()) throw new Error(`Invariant failed: ${description}`);
  }
}

function countRows(db: DatabaseSync, table: string): bigint {
  const query = db.prepare(`SELECT count(*) AS total FROM "${table.replaceAll('"', '""')}"`);
  query.setReadBigInts(true);
  const count = query.get()?.total;
  if (typeof count !== 'bigint') throw new Error(`Could not count rows in ${table}`);
  return count;
}

function countTables(db: DatabaseSync): Map<string, bigint> {
  const counts = new Map<string, bigint>();
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
    if (typeof name === 'string') counts.set(name, countRows(db, name));
  }
  return counts;
}

function checkSnapshotCounts(db: DatabaseSync, copy: DatabaseSync): Map<string, bigint> {
  const snapshot = countTables(copy);
  const live = countTables(db);
  for (const table of new Set([...snapshot.keys(), ...live.keys()])) {
    if (snapshot.get(table) !== live.get(table)) {
      throw new Error(`Snapshot row counts differ from the live database in ${table}. Stop the service and imports before migrating.`);
    }
  }
  return snapshot;
}

function writeBackup<T>(paths: Storage, db: DatabaseSync, kind: BackupKind, check: (copy: DatabaseSync) => T) {
  const temp = mkdtempSync(join(paths.backups, '.backup-'));
  const staged = join(temp, 'snapshot.db');
  try {
    writeFileSync(staged, '', { mode: 0o600, flag: 'wx' });
    db.prepare('VACUUM INTO ?').run(staged);
    const result = withDatabase(staged, copy => {
      integrityChecks(copy);
      return check(copy);
    });
    const path = publishBackup(paths.backups, kind, staged);
    pruneBackups(paths.backups);
    return { path, result };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function seed(db: DatabaseSync, vocabulary: VocabularyFile, timeZone: string, dayStartHour: number): void {
  const now = new Date();
  const today = now.toLocaleDateString('sv-SE', { timeZone });
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now));
  const day = hour >= dayStartHour ? today
    : new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const at = now.toISOString();
  db.prepare("INSERT INTO setting (key, value) VALUES ('day_start_hour', ?)").run(String(dayStartHour));
  const source = db.prepare('INSERT INTO source (key, name, kind) VALUES (?, ?, ?)');
  source.run('assistant', 'Assistant', 'assistant');
  const cli = source.run('cli', 'CLI', 'cli').lastInsertRowid;
  db.prepare(`
    INSERT INTO context_item (kind, body, valid_from, source_id, created_at, updated_at, updated_by)
    VALUES ('profile', ?, ?, ?, ?, ?, ?)
  `).run(JSON.stringify({ key: 'time_zone', value: timeZone }), day, cli, at, at, cli);

  const alias = db.prepare('INSERT INTO alias (vocab, alias, alias_key, target_id, input_factor) VALUES (?, ?, ?, ?, ?)');
  const metric = db.prepare(`
    INSERT INTO metric (key, name, description, category, unit, value_type, daily_reducer,
                        display_unit, codes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const conversion = db.prepare('INSERT INTO metric_conversion (metric_id, unit, factor, offset) VALUES (?, ?, ?, ?)');
  for (const entry of vocabulary.metrics) {
    const codes = entry.codes ? JSON.stringify(entry.codes) : null;
    const id = metric.run(entry.key, entry.name, entry.description, entry.category, entry.unit, entry.value_type,
      entry.daily_reducer, entry.display_unit ?? null, codes, at, at).lastInsertRowid;
    for (const item of entry.conversions ?? []) conversion.run(id, item.unit, item.factor, item.offset);
    for (const item of entry.aliases ?? []) {
      const label = typeof item === 'string' ? item : item.alias;
      alias.run('metric', label, matchKey(label), id, typeof item === 'string' ? null : item.input_factor ?? null);
    }
  }
  const kind = db.prepare('INSERT INTO event_kind (key, name, description) VALUES (?, ?, ?)');
  for (const entry of vocabulary.event_kinds) {
    const id = kind.run(entry.key, entry.name, entry.description).lastInsertRowid;
    for (const label of entry.aliases ?? []) alias.run('event_kind', label, matchKey(label), id, null);
  }
  const slot = db.prepare('INSERT INTO meal_slot (key, nominal_local_time) VALUES (?, ?)');
  for (const entry of vocabulary.meal_slots) slot.run(entry.key, entry.nominal_local_time);
}

export function init(timeZone: string, dayStartHour: number, vocabularyPath?: string): string {
  const files = migrations();
  const paths = storage({ create: true });
  if (lstatSync(paths.database, { throwIfNoEntry: false })) {
    withLiveDatabase(paths, db => pendingMigrations(db, files));
    throw new Error(`Database already initialized at ${paths.database}`);
  }
  for (const suffix of ['-wal', '-shm']) {
    if (lstatSync(paths.database + suffix, { throwIfNoEntry: false })) {
      throw new Error(`Found a SQLite sidecar without a database at ${paths.database + suffix}`);
    }
  }
  const vocabulary = readVocabulary(vocabularyPath ?? starter, { includeMeal: true });
  writeFileSync(paths.database, '', { flag: 'wx', mode: 0o600 });
  try {
    withDatabase(paths.database, db => {
      enableWal(db);
      for (const file of files) applyMigration(db, file);
      transaction(db, () => seed(db, vocabulary, timeZone, dayStartHour));
      integrityChecks(db);
      checkInvariants(db);
    });
  } catch (error) {
    discardDatabase(paths.database);
    throw error;
  }
  return paths.database;
}

export function migrate(): number {
  const paths = storage();
  const files = migrations();
  let snapshot: string | undefined;
  try {
    return withLiveDatabase(paths, db => {
      const pending = pendingMigrations(db, files);
      if (pending.length === 0) {
        integrityChecks(db);
        checkInvariants(db);
        enableWal(db);
        return 0;
      }
      const backup = writeBackup(paths, db, 'pre-migrate', copy => checkSnapshotCounts(db, copy));
      snapshot = backup.path;
      enableWal(db);
      for (const file of pending) applyMigration(db, file);
      integrityChecks(db);
      checkInvariants(db);
      for (const table of recordTables) {
        const before = backup.result.get(table) ?? 0n;
        const after = countRows(db, table);
        if (before !== after) throw new Error(`Record count changed in ${table} (${before} to ${after})`);
      }
      return pending.length;
    });
  } catch (error) {
    if (snapshot === undefined) throw error;
    try {
      replaceDatabase(paths, snapshot, file => withDatabase(file, integrityChecks),
        () => withDatabase(paths.database, enableWal));
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], `Migration failed and could not restore ${snapshot}: ${error}; ${restoreError}`);
    }
    throw new Error(`${error instanceof Error ? error.message : String(error)}. Restored pre-migrate snapshot ${snapshot}`, { cause: error });
  }
}

export function backup(kind: BackupKind): string {
  const paths = storage();
  return withLiveDatabase(paths, db => {
    pendingMigrations(db, migrations(), () => {});
    enableWal(db);
    return writeBackup(paths, db, kind, () => {}).path;
  });
}

function verifyImage(file: string, files: Migration[]): Migration[] {
  return withDatabase(file, db => {
    integrityChecks(db);
    const pending = pendingMigrations(db, files);
    if (pending.length === 0) checkInvariants(db);
    return pending;
  });
}

export function verify(file: string): Migration[] {
  const paths = storagePaths();
  if (lstatSync(paths.home, { throwIfNoEntry: false })) checkStorage(paths);
  const source = requireBackupFile(file);
  const directory = mkdtempSync(join(tmpdir(), 'health-hub-verify-'));
  try {
    const copy = join(directory, 'snapshot.db');
    copyFileSync(source, copy);
    chmodSync(copy, 0o600);
    return verifyImage(copy, migrations());
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function checkRestoreTarget(paths: Storage, files: Migration[]): void {
  if (!lstatSync(paths.database, { throwIfNoEntry: false })) return;
  try {
    withDatabase(paths.database, db => {
      if (hasHistory(db)) refuseNewer(db, files);
    });
  } catch (error) {
    // A damaged live file can be replaced. SQLITE_CORRUPT and SQLITE_NOTADB
    // are primary result codes in the low byte of node:sqlite's errcode.
    const code = error instanceof Error && 'errcode' in error && typeof error.errcode === 'number'
      ? error.errcode & 0xff : undefined;
    if (code !== 11 && code !== 26) throw error;
  }
}

export function restore(file: string): Migration[] {
  const source = requireBackupFile(file);
  const paths = storage({ create: true });
  const files = migrations();
  return replaceDatabase(paths, source, copy => {
    const pending = verifyImage(copy, files);
    checkRestoreTarget(paths, files);
    return pending;
  }, () => withDatabase(paths.database, enableWal));
}

export function doctor(fix: boolean, finding: (message: string) => void, reportWatch: (message: string) => void): void {
  const paths = storagePaths();
  if (fix) checkStorage(paths, { fix: true });
  for (const path of stagingFiles(paths)) {
    finding(`Staging path ${path} is safe to delete when no hh command is running.`);
  }
  checkStorage(paths);
  withLiveDatabase(paths, db => {
    const pending = pendingMigrations(db, migrations(), finding);
    if (pending.length > 0) {
      finding(`Pending migrations: ${pending.map(file => file.name).join(', ')}. Run hh migrate.`);
      finding('Invariants not run because migrations are pending.');
    }
    integrityChecks(db);
    if (pending.length === 0) checkInvariants(db);
  });
  const watch = watchSpoolStatus(paths.home, fix);
  if (watch) reportWatch(`Watch spool: ${watch.count} final file(s), newest modification time: ${watch.newest?.toISOString() ?? 'none'}`);
}
export type Cell = string | number | null;
export type Row = Record<string, Cell>;
type Table = 'metric' | 'event_kind' | 'alias' | 'metric_conversion' | 'meal_slot' | 'source' |
  'observation' | 'event' | 'context_item' | 'setting' | 'request_key' | 'change_log' |
  'import_run' | 'import_run_day' | 'food' | 'food_alias' | 'food_serving' | 'food_nutrient' |
  'recipe_ingredient' | 'intake' | 'intake_nutrient' | 'intake_nutrient_gap';
type ReadTable = Table | 'live_intake' | 'live_event';

type Cursor = { order: string; type: string; id: number };
type ReadRecordType = 'observation' | 'event' | 'food' | 'intake' | 'context' | 'change';
type HistoryFilter = {
  deleted?: boolean;
  fromDay?: string;
  toDay?: string;
  since?: string;
  until?: string;
  ids?: number[];
  metrics?: number[];
  kinds?: number[];
  contextKinds?: string[];
  omitZone?: boolean;
  cursor?: Cursor;
  limit: number;
};

function rowOf(raw: Record<string, SQLOutputValue>): Row {
  const result: Row = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== null && typeof value !== 'number' && typeof value !== 'string') {
      throw new Error(`Unexpected SQLite value in ${key}`);
    }
    result[key] = value;
  }
  return result;
}

export function textField(row: Row, field: string): string {
  const value = row[field];
  if (typeof value !== 'string') throw new Error(`Expected text in ${field}`);
  return value;
}

export function numberField(row: Row, field: string): number {
  const value = row[field];
  if (typeof value !== 'number') throw new Error(`Expected a number in ${field}`);
  return value;
}

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function conditions(match: Row): string {
  return Object.keys(match).map(key => `${identifier(key)} IS ?`).join(' AND ') || '1';
}

export class ServiceDatabase {
  readonly #db: DatabaseSync;
  readonly #paths: Storage;

  constructor(db: DatabaseSync, paths: Storage) {
    this.#db = db;
    this.#paths = paths;
  }

  close(): void {
    this.#db.close();
  }

  atomic<T>(write: () => T, dryRun = false): T {
    return transaction(this.#db, write, dryRun);
  }

  read<T>(query: () => T): T {
    return transaction(this.#db, query, false, 'read');
  }

  async previewCopy(): Promise<ServiceDatabase> {
    // Keep one connection to the named in-memory database while SQLite copies into it.
    const uri = `file:health-hub-preview-${randomUUID()}?mode=memory&cache=shared`;
    const copy = openDatabase(uri);
    try {
      await copySqlite(this.#db, uri);
      return new ServiceDatabase(copy, this.#paths);
    } catch (error) {
      copy.close();
      throw error;
    }
  }

  checkpoint<T>(write: () => T): T {
    this.#db.exec('SAVEPOINT import_item');
    try {
      const result = write();
      this.#db.exec('RELEASE import_item');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK TO import_item; RELEASE import_item');
      throw error;
    }
  }

  preImportBackup(): string {
    return writeBackup(this.#paths, this.#db, 'pre-import', () => {}).path;
  }

  find(table: ReadTable, match: Row): Row | undefined {
    const raw = this.#db.prepare(`SELECT * FROM ${table} WHERE ${conditions(match)} LIMIT 1`).get(...Object.values(match));
    return raw && rowOf(raw);
  }

  rows(table: ReadTable, match: Row = {}): Row[] {
    return this.#db.prepare(`SELECT * FROM ${table} WHERE ${conditions(match)}`).all(...Object.values(match)).map(rowOf);
  }

  requestWrites(key: string) {
    const rows = this.#db.prepare(`
      WITH touched AS (
        SELECT DISTINCT tbl, row_id FROM change_log WHERE request_key = ?
      ), ranked AS (
        SELECT tbl, row_id, count(*) OVER (PARTITION BY tbl) AS total,
          row_number() OVER (PARTITION BY tbl ORDER BY row_id) AS position
        FROM touched
      )
      SELECT tbl, row_id, total FROM ranked WHERE position <= 100 ORDER BY tbl, row_id
    `).all(key).map(rowOf);
    return Object.fromEntries(Array.from(Map.groupBy(rows, row => textField(row, 'tbl')), ([table, group]) => {
      const count = numberField(group[0]!, 'total');
      return [table, { ids: group.map(row => numberField(row, 'row_id')), count, truncated: count > group.length }];
    }));
  }

  add(table: Table, fields: Row): Row {
    const names = Object.keys(fields).map(identifier);
    const raw = this.#db.prepare(`
      INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')}) RETURNING *
    `).get(...Object.values(fields));
    if (!raw) throw new Error(`Insert into ${table} returned no row`);
    return rowOf(raw);
  }

  addMealSlot(key: string, time: string): number {
    const row = this.#db.prepare('INSERT INTO meal_slot (key, nominal_local_time) VALUES (?, ?) RETURNING rowid')
      .get(key, time);
    if (!row) throw new Error('Meal slot insert returned no row');
    return numberField(rowOf(row), 'rowid');
  }

  update(table: Table, id: number, fields: Row): Row {
    const assignments = Object.keys(fields).map(key => `${identifier(key)} = ?`);
    const raw = this.#db.prepare(`UPDATE ${table} SET ${assignments.join(', ')} WHERE id = ? RETURNING *`)
      .get(...Object.values(fields), id);
    if (!raw) throw new Error(`Update of ${table} ${id} returned no row`);
    return rowOf(raw);
  }

  remove(table: 'alias' | 'metric_conversion' | 'food_alias' | 'food_serving' | 'food_nutrient' |
    'recipe_ingredient' | 'intake_nutrient' | 'intake_nutrient_gap', match: Row): void {
    this.#db.prepare(`DELETE FROM ${table} WHERE ${conditions(match)}`).run(...Object.values(match));
  }

  dependentRecipes(ids: number[]): number[] {
    return this.#db.prepare(`
      WITH RECURSIVE affected(id) AS (
        SELECT value FROM json_each(?)
        UNION
        SELECT recipe_id FROM recipe_ingredient JOIN affected ON food_id = affected.id
      )
      SELECT id FROM affected
    `).all(JSON.stringify(ids)).map(row => numberField(rowOf(row), 'id'));
  }

  foodIntakeCandidates(foodId: number, from: string | null, through: string | null): Row[] {
    return this.#db.prepare(`
      SELECT * FROM live_intake
      WHERE (food_id = ? OR food_id IS NULL) AND (? IS NULL OR day >= ?) AND (? IS NULL OR day <= ?)
      ORDER BY id
    `).all(foodId, from, from, through, through).map(rowOf);
  }

  foodUsage(mode: 'recent' | 'frequent', slot: string | null, includeArchived: boolean, limit: number) {
    const from = `FROM live_intake i JOIN live_event e ON e.id = i.meal_event_id
      WHERE (? IS NULL OR json_extract(e.attributes, '$.slot') = ?)`;
    const foods = this.#db.prepare(`
      SELECT i.food_id AS id, count(*) AS uses, max(e.start_utc) AS latest ${from}
      AND i.food_id IN (SELECT id FROM food WHERE ? OR archived_at IS NULL)
      GROUP BY i.food_id ORDER BY ${mode === 'frequent' ? 'uses DESC, ' : ''}latest DESC, id DESC LIMIT ?
    `).all(slot, slot, Number(includeArchived), limit).map(rowOf);
    const adHoc = this.#db.prepare(`
      SELECT i.*, e.start_utc ${from} AND i.food_id IS NULL ORDER BY e.start_utc DESC, i.id DESC LIMIT ?
    `).all(slot, slot, limit).map(rowOf);
    return { foods, adHoc };
  }

  mealUsage(kind: number, from: string, through: string, slot: string | null, includeArchived: boolean): Row[] {
    return this.#db.prepare(`
      SELECT i.*, e.start_utc, json_extract(e.attributes, '$.slot') AS slot
      FROM live_event e JOIN live_intake i ON i.meal_event_id = e.id
      WHERE e.kind_id = ? AND e.day BETWEEN ? AND ?
        AND (? IS NULL OR json_extract(e.attributes, '$.slot') = ?)
        AND (? OR NOT EXISTS (
          SELECT 1 FROM live_intake line JOIN food f ON f.id = line.food_id
          WHERE line.meal_event_id = e.id AND f.archived_at IS NOT NULL
        ))
      ORDER BY e.start_utc DESC, e.id DESC, i.id
    `).all(kind, from, through, slot, slot, Number(includeArchived)).map(rowOf);
  }

  nearbyEvent(kind: number, from: string, to: string, id: number): Row | undefined {
    const raw = this.#db.prepare(`
      SELECT id, start_utc FROM live_event
      WHERE kind_id = ? AND start_utc BETWEEN ? AND ? AND id <> ?
      ORDER BY start_utc, id LIMIT 1
    `).get(kind, from, to, id);
    return raw && rowOf(raw);
  }

  vocabularyCounts(vocab: 'metric' | 'event_kind', all = false): Map<number, number> {
    const query = vocab === 'metric' ? `
      WITH refs(metric_id, kind, record_id) AS (
        SELECT metric_id, 'observation', id FROM ${all ? 'observation' : 'live_observation'}
        UNION ALL
        SELECT n.metric_id, 'food', f.id FROM food_nutrient n JOIN food f ON f.id = n.food_id
        ${all ? '' : 'WHERE f.archived_at IS NULL'}
        UNION ALL
        SELECT n.metric_id, 'intake', i.id FROM intake_nutrient n
          JOIN ${all ? 'intake' : 'live_intake'} i ON i.id = n.intake_id
        UNION ALL
        SELECT g.metric_id, 'intake', i.id FROM intake_nutrient_gap g
          JOIN ${all ? 'intake' : 'live_intake'} i ON i.id = g.intake_id
        ${all ? `UNION ALL
        SELECT m.id, 'context', c.id FROM context_item c JOIN metric m ON m.key = json_extract(c.body, '$.metric')
        WHERE c.kind = 'target'
        UNION ALL
        SELECT m.id, 'context', c.id FROM context_item c JOIN json_each(c.body, '$.metrics') j
          JOIN metric m ON m.key = j.value WHERE c.kind = 'goal'
        UNION ALL
        SELECT m.id, 'context', c.id FROM context_item c JOIN json_each(c.body, '$.nutrients') j
          JOIN metric m ON m.key = j.key WHERE c.kind = 'supplement'` : ''}
      )
      SELECT metric_id AS id, count(*) AS total FROM (SELECT DISTINCT * FROM refs) GROUP BY metric_id
    ` : `
      SELECT kind_id AS id, count(*) AS total FROM ${all ? 'event' : 'live_event'} GROUP BY kind_id
    `;
    return new Map(this.#db.prepare(query).all().map(rowOf)
      .map(row => [numberField(row, 'id'), numberField(row, 'total')]));
  }

  openContext(kind: 'target' | 'profile', key: string): Row[] {
    // Decode both JSON values in SQLite so lone surrogates survive binding.
    return this.#db.prepare(`
      SELECT * FROM context_item WHERE kind = ? AND deleted_at IS NULL AND valid_to IS NULL
        AND json_extract(body, ?) = json_extract(?, '$') ORDER BY id
    `).all(kind, kind === 'profile' ? '$.key' : '$.metric', JSON.stringify(key)).map(rowOf);
  }

  overlappingContext(kind: 'target' | 'profile', key: string, from: string, to: string | null, except: number | null): Row | undefined {
    if (to === from) return;
    const row = this.#db.prepare(`
      SELECT id FROM context_item
      WHERE kind = ? AND deleted_at IS NULL AND id IS NOT ? AND json_extract(body, ?) = json_extract(?, '$')
        AND (valid_to IS NULL OR valid_to > valid_from)
        AND (? IS NULL OR valid_from < ?) AND (valid_to IS NULL OR valid_to > ?)
      ORDER BY valid_from, id LIMIT 1
    `).get(kind, except, kind === 'profile' ? '$.key' : '$.metric', JSON.stringify(key), to, to, from);
    return row && rowOf(row);
  }

  supplementItems(from: string | null, through: string | null): Row[] {
    return this.#db.prepare(`
      SELECT c.*, s.key AS source FROM context_item c JOIN source s ON s.id = c.source_id
      WHERE c.kind = 'supplement' AND c.deleted_at IS NULL
        AND (c.valid_to IS NULL OR c.valid_to > c.valid_from)
        AND (? IS NULL OR c.valid_to IS NULL OR c.valid_to > ?)
        AND (? IS NULL OR c.valid_from <= ?)
      ORDER BY c.valid_from, c.id
    `).all(from, from, through, through).map(rowOf);
  }

  nutrientTargets(day: string, limit: number): Row[] {
    return this.#db.prepare(`
      SELECT c.id, c.body, m.id AS metric_id FROM context_item c
      JOIN metric m ON m.key = json_extract(c.body, '$.metric')
      WHERE c.kind = 'target' AND m.category = 'nutrient' AND c.deleted_at IS NULL
        AND c.valid_from <= ? AND (c.valid_to IS NULL OR c.valid_to > ?)
      ORDER BY c.valid_from DESC, c.id DESC LIMIT ?
    `).all(day, day, limit).map(rowOf);
  }

  eventObservations(eventId: number, limit: number): Row[] {
    return this.#db.prepare(`
      SELECT * FROM observation WHERE event_id = ? AND deleted_at IS NULL ORDER BY id LIMIT ?
    `).all(eventId, limit).map(rowOf);
  }

  coverage(limit: number, sourceLimit: number) {
    const summary = `
      WITH records(vocab, entry_id, source_id, day, start) AS (
        SELECT 'metric', metric_id, source_id, day, start_utc FROM live_observation
        UNION ALL
        SELECT 'event_kind', kind_id, source_id, day, start_utc FROM live_event
        UNION ALL
        SELECT 'metric', n.metric_id, i.source_id, i.day, e.start_utc
        FROM (SELECT DISTINCT intake_id, metric_id FROM intake_nutrient) n
        JOIN live_intake i ON i.id = n.intake_id JOIN live_event e ON e.id = i.meal_event_id
      ), sources AS (
        SELECT vocab, entry_id, source_id, min(day) AS first_day, max(day) AS last_day,
          count(*) AS count, max(start) AS latest FROM records GROUP BY vocab, entry_id, source_id
      ), entries AS (
        SELECT r.vocab, r.entry_id, coalesce(m.key, k.key) AS key, coalesce(m.category, 'event_kind') AS category,
          min(r.first_day) AS first_day, max(r.last_day) AS last_day, sum(r.count) AS count, max(r.latest) AS latest
        FROM sources r LEFT JOIN metric m ON r.vocab = 'metric' AND m.id = r.entry_id
        LEFT JOIN event_kind k ON r.vocab = 'event_kind' AND k.id = r.entry_id
        GROUP BY r.vocab, r.entry_id
      )`;
    const entries = this.#db.prepare(`${summary}
      SELECT e.vocab, e.key, e.category, e.first_day, e.last_day, e.count,
        (SELECT json_group_array(key ORDER BY key) FROM (
          SELECT s.key FROM sources r JOIN source s ON s.id = r.source_id
          WHERE r.vocab = e.vocab AND r.entry_id = e.entry_id ORDER BY s.key LIMIT ?
        )) AS sources
      FROM (SELECT * FROM entries ORDER BY latest DESC, vocab, key LIMIT ?) e
      ORDER BY e.latest DESC, e.vocab, e.key
    `).all(sourceLimit, limit).map(rowOf);
    const categories = this.#db.prepare(`${summary}
      SELECT category, count(*) AS entries, sum(count) AS records FROM entries GROUP BY category ORDER BY category
    `).all().map(rowOf);
    return { entries, categories };
  }

  lastImports(limit: number): Row[] {
    return this.#db.prepare(`
      WITH ranked AS (
        SELECT *, row_number() OVER (PARTITION BY source_id ORDER BY started_at DESC, id DESC) AS position
        FROM import_run WHERE dry_run = 0
      )
      SELECT s.key AS source, r.started_at, r.finished_at, r.refused_items, r.conflicts, r.error IS NOT NULL AS failed
      FROM ranked r JOIN source s ON s.id = r.source_id
      WHERE r.position = 1 ORDER BY r.started_at DESC, r.id DESC LIMIT ?
    `).all(limit).map(rowOf);
  }

  *queryObservations(metric: number, from: string, through: string): Iterable<Row> {
    const rows = this.#db.prepare(`
      SELECT o.id, o.day, o.start_utc, o.value_num, o.reported_unit, o.qualifier, o.basis, s.key AS source
      FROM live_observation o JOIN source s ON s.id = o.source_id
      WHERE o.metric_id = ? AND o.day BETWEEN ? AND ? AND o.value_num IS NOT NULL
    `).iterate(metric, from, through);
    for (const row of rows) yield rowOf(row);
  }

  *queryEvents(kind: number, from: string, through: string): Iterable<Row> {
    const rows = this.#db.prepare(`
      SELECT e.id, e.day, e.start_utc, e.end_utc, e.start_offset_min, e.end_offset_min,
        e.time_precision, e.attributes, e.basis, s.key AS source
      FROM live_event e JOIN source s ON s.id = e.source_id
      WHERE e.kind_id = ? AND e.day BETWEEN ? AND ?
    `).iterate(kind, from, through);
    for (const row of rows) yield rowOf(row);
  }

  *queryIntakeParts(metric: number, from: string, through: string): Iterable<Row> {
    const rows = this.#db.prepare(`
      SELECT i.id, i.day, e.start_utc, n.amount, n.basis, g.metric_id IS NOT NULL AS gap, s.key AS source
      FROM live_intake i JOIN live_event e ON e.id = i.meal_event_id JOIN source s ON s.id = i.source_id
      LEFT JOIN intake_nutrient n ON n.intake_id = i.id AND n.metric_id = ?
      LEFT JOIN intake_nutrient_gap g ON g.intake_id = i.id AND g.metric_id = ?
      WHERE i.day BETWEEN ? AND ?
      ORDER BY e.day, i.id, n.basis
    `).iterate(metric, metric, from, through);
    for (const row of rows) yield rowOf(row);
  }

  history(type: ReadRecordType, filter: HistoryFilter): Row[] {
    const live = !filter.deleted;
    const specs = {
      observation: {
        columns: `r.*, m.key AS metric, e.kind_id AS parent_kind, e.start_utc AS parent_start,
          e.end_utc AS parent_end, e.start_offset_min AS parent_start_offset,
          e.end_offset_min AS parent_end_offset, e.time_precision AS parent_precision,
          e.tz_assumed AS parent_assumed, e.day AS parent_day`,
        from: `${live ? 'live_observation' : 'observation'} r JOIN metric m ON m.id = r.metric_id
          LEFT JOIN ${live ? 'live_event' : 'event'} e ON e.id = r.event_id`,
        order: 'COALESCE(e.start_utc, r.start_utc)',
        day: 'COALESCE(e.day, r.day)',
      },
      event: {
        columns: 'r.*, k.key AS kind',
        from: `${live ? 'live_event' : 'event'} r JOIN event_kind k ON k.id = r.kind_id`,
        order: 'r.start_utc',
        day: 'r.day',
      },
      food: { columns: 'r.*', from: 'food r', order: "COALESCE(r.created_at, '')", day: null },
      intake: {
        columns: 'r.*, e.day AS meal_day, e.start_utc',
        from: `${live ? 'live_intake' : 'intake'} r JOIN ${live ? 'live_event' : 'event'} e ON e.id = r.meal_event_id`,
        order: 'e.start_utc', day: 'e.day',
      },
      context: {
        columns: 'r.*', from: 'context_item r', order: 'COALESCE(r.created_at, r.valid_from)', day: 'r.valid_from',
      },
      change: {
        columns: 'r.*', from: 'change_log r', order: 'r.at', day: 'r.at',
      },
    };
    const spec = specs[type];
    const where: string[] = [];
    const args: Cell[] = [];
    const bind = (clause: string, ...values: Cell[]) => {
      where.push(clause);
      args.push(...values);
    };
    const include = (field: string, ids: number[] | undefined) => {
      if (ids !== undefined) bind(`${field} IN (${ids.map(() => '?').join(', ')})`, ...ids);
    };
    include('r.id', filter.ids);
    if (type === 'observation') {
      include('r.metric_id', filter.metrics);
      include('e.kind_id', filter.kinds);
    }
    if (type === 'event') include('r.kind_id', filter.kinds);
    if (type === 'intake') {
      include('e.kind_id', filter.kinds);
      if (filter.metrics) {
        const placeholders = filter.metrics.map(() => '?').join(', ');
        bind(`EXISTS (SELECT 1 FROM intake_nutrient n WHERE n.intake_id = r.id AND n.metric_id IN (${placeholders}))`,
          ...filter.metrics);
      }
    }

    if (type === 'change') {
      if (filter.since) bind('r.at >= ?', filter.since);
      if (filter.until) bind('r.at < ?', filter.until);
    } else if (type === 'context') {
      if (filter.contextKinds !== undefined) bind(`r.kind IN (${filter.contextKinds.map(() => '?').join(', ')})`,
        ...filter.contextKinds);
      if (filter.omitZone) where.push("(r.kind <> 'profile' OR json_extract(r.body, '$.key') IS NOT 'time_zone')");
      if (live) where.push('r.deleted_at IS NULL');
      if (filter.fromDay || filter.toDay) where.push('(r.valid_to IS NULL OR r.valid_to > r.valid_from)');
      if (filter.fromDay) bind('(r.valid_to IS NULL OR r.valid_to > ?)', filter.fromDay);
      if (filter.toDay) bind('r.valid_from <= ?', filter.toDay);
    } else if (spec.day) {
      if (filter.fromDay) bind(`${spec.day} >= ?`, filter.fromDay);
      if (filter.toDay) bind(`${spec.day} <= ?`, filter.toDay);
    }

    if (filter.cursor) {
      bind(`(${spec.order} < ? OR (${spec.order} = ? AND (? < ? OR (? = ? AND r.id < ?))))`,
        filter.cursor.order, filter.cursor.order, type, filter.cursor.type, type, filter.cursor.type, filter.cursor.id);
    }
    const predicate = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.#db.prepare(`
      SELECT ${spec.columns}, ${spec.order} AS _order, s.key AS source, s2.key AS updated_by_source
      FROM ${spec.from}
      JOIN source s ON s.id = r.source_id
      LEFT JOIN source s2 ON s2.id = ${type === 'change' ? 'NULL' : 'r.updated_by'}
      ${predicate}
      ORDER BY _order DESC, r.id DESC LIMIT ?
    `).all(...args, filter.limit).map(rowOf);
  }
}
