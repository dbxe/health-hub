import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readVocabulary } from '../src/vocabulary.ts';

const repository = fileURLToPath(new URL('..', import.meta.url));
const migrationVersion = Math.max(...readdirSync(join(repository, 'migrations'))
  .filter(name => name.endsWith('.sql')).map(name => Number(name.slice(0, 4))));
const testMigration = `${String(migrationVersion + 1).padStart(4, '0')}_test.sql`;
const pendingTestMigration = new RegExp(`Pending migrations: ${testMigration.replace('.', '\\.')}`);

function installation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  for (const name of ['src', 'migrations', 'vocabulary', 'package.json']) {
    cpSync(join(repository, name), join(repo, name), { recursive: true });
  }
  symlinkSync(join(repository, 'node_modules'), join(repo, 'node_modules'), 'dir');
  const home = join(root, 'data');
  const database = join(home, 'health.db');
  const backups = join(home, 'backups');
  const env = { ...process.env, HEALTH_HUB_HOME: home, TZ: 'Asia/Tokyo' };

  function node(args: string[], environment = env) {
    const result = spawnSync(process.execPath, args, { cwd: repo, env: environment, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  }
  function run(args: string[], preload?: string) {
    const options = preload ? ['--import', preload] : [];
    return node([...options, 'src/hh.ts', ...args]);
  }
  function ok(args: string[]): string {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function refuse(args: string[], message: RegExp, preload?: string): string {
    const result = run(args, preload);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, message);
    return result.stderr;
  }
  function sql<T>(use: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(database);
    try {
      return use(db);
    } finally {
      db.close();
    }
  }
  function migration(sql: string) {
    const file = join(repo, 'migrations', testMigration);
    writeFileSync(file, sql);
    return file;
  }
  function preload(code: string): string {
    const hook = join(root, 'fault.mjs');
    writeFileSync(hook, code);
    return hook;
  }

  return { root, repo, home, database, backups, env, node, run, ok, refuse, sql, migration, preload };
}

type Installation = ReturnType<typeof installation>;

function insertMeal(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO event (id, kind_id, start_utc, start_offset_min, tz_assumed, time_precision, day, source_id, basis)
    VALUES (100, (SELECT id FROM event_kind WHERE key = 'meal'), '2000-01-01T12:00:00.000Z',
            0, 0, 'exact', '2000-01-01', (SELECT id FROM source WHERE key = 'cli'), 'self_report');
  `);
}

function version(db: DatabaseSync) {
  return db.prepare('SELECT max(version) AS version FROM schema_migration').get()?.version;
}

function serviceStart(app: Installation) {
  return app.node(['src/server.ts']);
}

const start = ['init', '--time-zone', 'Etc/UTC'];

test('fresh init creates the schema, private storage, settings and starter vocabulary', t => {
  const app = installation(t);
  app.refuse(['init'], /requires --time-zone/);
  app.refuse(['init', '--time-zone', 'UTC', '--day-start-hour', '24'], /integer from 0 to 23/);
  app.refuse(['init', '--time-zone', '+09:00'], /Invalid IANA time zone/);
  app.ok(['init', '--time-zone', 'America/Los_Angeles', '--day-start-hour', '6']);
  assert.equal(statSync(app.home).mode & 0o777, 0o700);
  assert.equal(statSync(app.backups).mode & 0o777, 0o700);
  assert.equal(statSync(app.database).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(app.home).sort(), ['backups', 'health.db', 'logs']);
  app.sql(db => {
    assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    assert.equal(version(db), migrationVersion);
    assert.equal(db.prepare("SELECT value FROM setting WHERE key = 'day_start_hour'").get()?.value, '6');
    assert.equal(db.prepare("SELECT json_extract(body, '$.value') AS zone FROM context_item WHERE kind = 'profile'").get()?.zone, 'America/Los_Angeles');
    assert.equal(db.prepare("SELECT count(*) AS n FROM alias WHERE alias_key = 'ldl-c'").get()?.n, 1);
    assert.equal(db.prepare("SELECT input_factor FROM alias WHERE alias_key = 'salt_equivalent'").get()?.input_factor, 1 / 2.54);
    assert.equal(db.prepare("SELECT factor FROM metric_conversion WHERE unit = 'h'").get()?.factor, 60);
    assert.equal(db.prepare("SELECT nominal_local_time FROM meal_slot WHERE key = 'dinner'").get()?.nominal_local_time, '19:00');
    assert.equal(db.prepare('SELECT count(*) AS n FROM event').get()?.n, 0);
  });
  app.refuse(start, /already initialized/);
  assert.equal(app.ok(['doctor']), 'Database checks passed');
});

test('a changed applied migration is refused before creating a snapshot', t => {
  const app = installation(t);
  app.ok(start);
  const file = join(app.repo, 'migrations', '0001_initial.sql');
  writeFileSync(file, readFileSync(file, 'utf8') + '\n-- changed applied migration\n');
  app.refuse(['migrate'], /0001_initial.sql.*checksum/);
  assert.deepEqual(readdirSync(app.backups), []);
  assert.equal(app.sql(version), migrationVersion);
  const diagnosis = app.ok(['doctor']);
  assert.match(diagnosis, /Finding: Applied migration 0001_initial.sql.*checksum/);
  assert.doesNotMatch(diagnosis, /Database checks passed/);
});

test('a migration containing BEGIN is refused', t => {
  const app = installation(t);
  app.ok(start);
  app.migration('CREATE TABLE scratch (value TEXT) STRICT; BEGIN; COMMIT;');
  app.refuse(['migrate'], /forbidden transaction statement BEGIN/);
  assert.equal(app.sql(version), migrationVersion);
  assert.equal(app.sql(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'scratch'").get()), undefined);
});

test('a table-rebuild migration passes under the foreign-key procedure', t => {
  const app = installation(t);
  app.ok(start);
  app.sql(insertMeal);
  app.migration(`
    CREATE TABLE source_new (
      id INTEGER PRIMARY KEY,
      key TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      description TEXT
    ) STRICT;
    INSERT INTO source_new (id, key, name, kind) SELECT id, key, name, kind FROM source;
    DROP TABLE source;
    ALTER TABLE source_new RENAME TO source;
    CREATE TRIGGER source_description AFTER INSERT ON source
    BEGIN
      UPDATE source SET description = NEW.name WHERE id = NEW.id;
    END;
  `);
  assert.match(app.ok(['migrate']), /Applied 1/);
  assert.equal(app.sql(version), migrationVersion + 1);
  assert.equal(app.sql(db => db.prepare('SELECT description FROM source WHERE key = ?').get('cli')?.description), null);
  assert.equal(app.sql(db => db.prepare('SELECT id FROM event').get()?.id), 100);
  assert.deepEqual(app.sql(db => db.prepare('PRAGMA foreign_key_check').all()), []);
});

test('a migration that drops rows fails the count check and restores the snapshot', t => {
  const app = installation(t);
  app.ok(start);
  app.sql(insertMeal);
  app.migration('DELETE FROM event;');
  app.refuse(['migrate'], /Record count changed in event.*Restored pre-migrate snapshot/);
  assert.equal(app.sql(version), migrationVersion);
  assert.equal(app.sql(db => db.prepare('SELECT id FROM event').get()?.id), 100);
  assert.equal(readdirSync(app.backups).filter(name => name.startsWith('pre-migrate-')).length, 1);
});

test('migrate accepts pending migrations, the service gate refuses them, and all commands refuse a newer database', t => {
  const app = installation(t);
  app.ok(start);
  const older = app.ok(['backup']);
  const file = app.migration('ALTER TABLE setting ADD COLUMN extra TEXT;');
  const diagnosis = app.ok(['doctor']);
  assert.match(diagnosis, pendingTestMigration);
  assert.match(diagnosis, /Invariants not run because migrations are pending/);
  const gate = serviceStart(app);
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /Pending migrations/);
  app.refuse(['import', 'unused-adapter.mjs'], /Pending migrations/);
  app.refuse(['vocabulary', 'add', 'vocabulary/starter.json'], /Pending migrations/);
  assert.equal(app.ok(['migrate']), 'Applied 1 migration(s)');
  const current = serviceStart(app);
  assert.equal(current.status, 0, current.stderr);

  const newer = app.ok(['backup']);
  rmSync(file);
  for (const args of [start, ['migrate'], ['backup'], ['restore', older], ['verify', newer], ['doctor'],
    ['vocabulary', 'add', 'vocabulary/starter.json']]) {
    app.refuse(args, /migrated by newer code/);
  }
  const olderGate = serviceStart(app);
  assert.equal(olderGate.status, 1);
  assert.match(olderGate.stderr, /migrated by newer code/);

  const fresh = installation(t);
  fresh.refuse(['restore', newer], /migrated by newer code/);
  assert.equal(existsSync(fresh.database), false);
  assert.ok(!readdirSync(fresh.home).some(name => name.startsWith('health.db.restoring-')));
});

test('restore accepts an older backup without invariants and migrate then runs them', t => {
  const app = installation(t);
  app.ok(start);
  app.sql(db => {
    insertMeal(db);
    db.exec(`
      INSERT INTO observation (metric_id, event_id, value_num, source_id, basis)
      VALUES ((SELECT id FROM metric WHERE key = 'body_mass'), 100, 50,
              (SELECT id FROM source WHERE key = 'cli'), 'self_report');
      UPDATE event SET deleted_at = '2000-01-01T13:00:00.000Z', deletion_id = 'synthetic' WHERE id = 100;
    `);
  });
  const older = app.ok(['backup']);
  app.migration('ALTER TABLE setting ADD COLUMN extra TEXT;');
  assert.match(app.ok(['verify', older]), /Pending migrations/);
  assert.match(app.ok(['restore', older]), /Pending migrations/);
  const diagnosis = app.ok(['doctor']);
  assert.match(diagnosis, /Pending migrations/);
  assert.match(diagnosis, /Invariants not run because migrations are pending/);
  assert.doesNotMatch(diagnosis, /Invariant failed/);
  app.refuse(['migrate'], /Invariant failed: live observation.*Restored pre-migrate snapshot/);
  assert.equal(app.sql(version), migrationVersion);
  app.sql(db => db.exec("UPDATE observation SET deleted_at = '2000-01-01T13:00:00.000Z', deletion_id = 'synthetic'"));
  assert.equal(app.ok(['migrate']), 'Applied 1 migration(s)');
  assert.equal(app.ok(['doctor']), 'Database checks passed');
});

test('aliases ＬＤＬ-c and ldl-C collide during init', t => {
  const app = installation(t);
  const file = join(app.root, 'custom.json');
  const metric = {
    key: 'ldl_cholesterol', name: 'LDL cholesterol', description: '', category: 'lab',
    unit: 'mg/dL', value_type: 'number', daily_reducer: 'last',
  };
  writeFileSync(file, JSON.stringify({ metrics: [{ ...metric, aliases: ['ＬＤＬ-c', 'ldl-C'] }] }));
  app.refuse([...start, '--vocabulary', file], /match key "ldl-c" collides.*ＬＤＬ-c.*ldl-C/);
  assert.equal(existsSync(app.database), false);

  writeFileSync(file, JSON.stringify({ metrics: [{ ...metric, aliases: ['  ＬＤＬ\u3000 C  '] }] }));
  app.ok([...start, '--vocabulary', file]);
  assert.equal(app.sql(db => db.prepare('SELECT alias_key FROM alias').get()?.alias_key), 'ldl c');
  assert.equal(app.sql(db => db.prepare('SELECT count(*) AS n FROM metric').get()?.n), 1);
});

test('vocabulary add fills an existing archive once and preserves its definitions and history', t => {
  const app = installation(t);
  const starterPath = 'vocabulary/starter.json';
  const starter = readVocabulary(join(app.repo, starterPath));
  const legacyFile = join(app.root, 'legacy.json');
  writeFileSync(legacyFile, JSON.stringify({
    metrics: [...starter.metrics.filter(metric => metric.category !== 'lab'), {
      key: 'ldl_cholesterol', name: 'Local LDL', description: 'Local definition', category: 'lab',
      unit: 'mg/dL', value_type: 'number', daily_reducer: 'last', aliases: ['LDL-C', 'Local LDL'],
      conversions: [{ unit: 'mg/L', factor: 0.1 }],
    }],
    event_kinds: [{ key: 'meal', name: 'Local meal', description: 'Local definition', aliases: ['Local meal'] }],
    meal_slots: [{ key: 'breakfast', nominal_local_time: '07:00' }],
  }));
  app.ok([...start, '--vocabulary', legacyFile]);
  app.sql(insertMeal);
  const args = ['vocabulary', 'add', starterPath];
  const records = ['metric', 'alias', 'metric_conversion', 'event_kind', 'meal_slot', 'event', 'change_log'] as const;
  const snapshot = () => app.sql(db => records.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const before = snapshot();
  const expected = {
    added: [
      ...starter.metrics.filter(metric => metric.category === 'lab' && metric.key !== 'ldl_cholesterol')
        .map(metric => ({ kind: 'metric', key: metric.key })),
      ...starter.event_kinds.filter(kind => kind.key !== 'meal').map(kind => ({ kind: 'event_kind', key: kind.key })),
      ...starter.meal_slots.filter(slot => slot.key !== 'breakfast').map(slot => ({ kind: 'meal_slot', key: slot.key })),
    ],
    skipped: [
      ...starter.metrics.filter(metric => metric.category !== 'lab' || metric.key === 'ldl_cholesterol')
        .map(metric => ({ kind: 'metric', key: metric.key })),
      { kind: 'event_kind', key: 'meal' }, { kind: 'meal_slot', key: 'breakfast' },
    ],
  };
  assert.deepEqual(JSON.parse(app.ok(args)), expected);
  assert.deepEqual(readdirSync(app.backups), []);
  const after = snapshot();
  assert.deepEqual(after.map((rows, index) => rows.slice(0, before[index]?.length)), before);
  app.sql(db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM metric_conversion WHERE metric_id = (SELECT id FROM metric WHERE key = 'ldl_cholesterol')")
      .get()?.n, 1);
    assert.equal(db.prepare("SELECT target_id FROM alias WHERE alias_key = 'hdl-c'").get()?.target_id,
      db.prepare("SELECT id FROM metric WHERE key = 'hdl_cholesterol'").get()?.id);
    assert.equal(db.prepare("SELECT count(*) AS n FROM change_log JOIN source ON source.id = source_id WHERE source.key = 'cli' AND op = 'insert'")
      .get()?.n, expected.added.length);
  });
  assert.deepEqual(JSON.parse(app.ok(args)), {
    added: [],
    skipped: [
      ...starter.metrics.map(metric => ({ kind: 'metric', key: metric.key })),
      ...starter.event_kinds.map(kind => ({ kind: 'event_kind', key: kind.key })),
      ...starter.meal_slots.map(slot => ({ kind: 'meal_slot', key: slot.key })),
    ],
  });
  assert.deepEqual(snapshot(), after);
});

test('vocabulary add refuses the whole file when a new entry collides with an archive alias', t => {
  const app = installation(t);
  app.ok(start);
  const file = join(app.root, 'collision.json');
  const collision = { key: 'collision', name: 'Collision', description: '', aliases: ['ＬＤＬ-C'] };
  const newKind = { key: 'new_kind', name: 'New kind', description: '' };
  writeFileSync(file, JSON.stringify({ event_kinds: [newKind, collision],
    meal_slots: [{ key: 'new_slot', nominal_local_time: '14:00' }] }));
  app.refuse(['vocabulary', 'add', file], /match key "ldl-c" collides.*ldl_cholesterol.*collision/);
  app.sql(db => {
    assert.equal(db.prepare("SELECT key FROM event_kind WHERE key IN ('new_kind', 'collision')").get(), undefined);
    assert.equal(db.prepare("SELECT key FROM meal_slot WHERE key = 'new_slot'").get(), undefined);
    assert.equal(db.prepare('SELECT row_id FROM change_log').get(), undefined);
  });
  writeFileSync(file, JSON.stringify({ event_kinds: [newKind] }));
  assert.deepEqual(JSON.parse(app.ok(['vocabulary', 'add', file])), {
    added: [{ kind: 'event_kind', key: 'new_kind' }], skipped: [],
  });
});

test('backup, verify and restore round trip an empty database', t => {
  const app = installation(t);
  app.ok(start);
  const backup = app.ok(['backup']);
  assert.match(backup, /\/backups\/daily-.*Z\.db$/);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(app.ok(['verify', backup]), `Verified ${backup}`);
  const external = join(app.root, 'off-site.db');
  copyFileSync(backup, external);
  chmodSync(external, 0o400);
  assert.equal(app.ok(['verify', external]), `Verified ${external}`);
  app.sql(insertMeal);

  assert.equal(app.ok(['restore', external]), `Restored ${external}`);
  assert.equal(statSync(external).mode & 0o777, 0o400);
  assert.equal(statSync(app.database).mode & 0o777, 0o600);
  assert.equal(app.sql(db => db.prepare('SELECT count(*) AS total FROM event').get()?.total), 0);
  assert.equal(app.sql(db => db.prepare("SELECT value FROM setting WHERE key = 'day_start_hour'").get()?.value), '4');
  assert.equal(app.ok(['doctor']), 'Database checks passed');

  const replaced = readdirSync(app.backups).find(name => name.startsWith('replaced-'));
  assert.ok(replaced);
  const old = new DatabaseSync(join(app.backups, replaced, 'health.db'), { readOnly: true });
  try {
    assert.equal(old.prepare('SELECT id FROM event').get()?.id, 100);
  } finally {
    old.close();
  }
});

const observationSeed = `
  INSERT INTO observation (id, metric_id, day, source_id, basis)
  VALUES (101, (SELECT id FROM metric ORDER BY id LIMIT 1), '2000-01-01',
          (SELECT id FROM source WHERE key = 'cli'), 'self_report');
`;
const intakeSeed = `
  INSERT INTO intake (meal_event_id, food_name, source_id, basis)
  VALUES (100, 'Synthetic item', (SELECT id FROM source WHERE key = 'cli'), 'self_report');
`;
const foodSeed = `
  INSERT INTO food (id, kind, name, name_key, yield_servings, source_id, basis)
  VALUES (102, 'recipe', 'Synthetic recipe', 'synthetic recipe', 1,
          (SELECT id FROM source WHERE key = 'cli'), 'self_report');
`;

const invalidArchives = [
  ['live intake under a deleted meal', `${intakeSeed} UPDATE event SET deleted_at = '2000-01-02' WHERE id = 100;`],
  ['observation day inconsistent with its parent', observationSeed.replace("'2000-01-01'", 'NULL')],
  ['intake parent is not a meal', `${intakeSeed} UPDATE event SET kind_id = (SELECT id FROM event_kind WHERE key = 'sleep') WHERE id = 100;`],
  ['cycle in the ingredient graph', `${foodSeed} INSERT INTO recipe_ingredient VALUES (102, 1, 102, 1, 'serving');`],
  ['duplicate vocabulary match key', `
    INSERT INTO alias (vocab, alias, alias_key, target_id)
    VALUES ('metric', 'Synthetic duplicate', 'synthetic duplicate', (SELECT min(id) FROM metric)),
           ('event_kind', 'Synthetic duplicate', 'synthetic duplicate', (SELECT min(id) FROM event_kind));
  `],
] as const;

function omitObservationDayCheck(app: Installation): void {
  // A schema without the table CHECK lets the separate invariant detect this bad row.
  const path = join(app.repo, 'migrations', '0001_initial.sql');
  const sql = readFileSync(path, 'utf8');
  const withoutCheck = sql.replace(/,\n  CHECK \(\(event_id IS NULL\) = \(day IS NOT NULL\)\)/, '');
  assert.notEqual(sql, withoutCheck);
  writeFileSync(path, withoutCheck);
}

const dayStart = "SELECT value FROM setting WHERE key = 'day_start_hour'";

function walWrite(app: Installation, file: string, value: number): void {
  // Exit without closing the SQLite handle so its committed write stays in the WAL.
  const result = app.node(['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    db.prepare("UPDATE setting SET value = ? WHERE key = 'day_start_hour'").run(${JSON.stringify(String(value))});
    process.exit(0);
  `]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(statSync(file + '-wal').size > 0);
}

function copyHook(app: Installation, afterCopy: string): string {
  return app.preload(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const copy = fs.copyFileSync;
    fs.copyFileSync = (from, to) => {
      copy(from, to);
      ${afterCopy}
    };
    syncBuiltinESMExports();
  `);
}

test('a restore failure during copy, verification, moving, installation or activation leaves the old database in place', t => {
  const app = installation(t);
  app.ok(start);
  const source = app.ok(['backup']);
  const badImage = join(app.root, 'invalid.db');
  writeFileSync(badImage, 'corrupted backup', { mode: 0o600 });
  app.sql(db => db.exec("UPDATE setting SET value = '8' WHERE key = 'day_start_hour'"));

  const backups = readdirSync(app.backups);
  function preserved() {
    assert.equal(app.sql(db => db.prepare(dayStart).get()?.value), '8');
    assert.deepEqual(readdirSync(app.backups), backups);
    assert.ok(!readdirSync(app.home).some(name => name.startsWith('health.db.restoring-')));
  }

  app.refuse(['restore', source], /injected copy failure/, copyHook(app, "throw new Error('injected copy failure');"));
  preserved();
  app.refuse(['restore', badImage], /file is not a database|integrity_check failed/);
  preserved();
  for (const from of [app.database, join(app.home, 'health.db.restoring-')]) {
    const hook = app.preload(`
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from.startsWith(${JSON.stringify(from)})) throw new Error('injected rename failure');
        return rename(from, to);
      };
      syncBuiltinESMExports();
    `);
    app.refuse(['restore', source], /injected rename failure/, hook);
    preserved();
  }
  const activation = app.preload(`
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql === 'PRAGMA journal_mode = WAL') throw new Error('injected activation failure');
      return prepare.call(this, sql);
    };
  `);
  app.refuse(['restore', source], /injected activation failure/, activation);
  preserved();
  app.ok(['restore', source]);
  assert.equal(app.sql(db => db.prepare(dayStart).get()?.value), '4');
});

test('doctor lists the stage left by an interrupted restore and a rerun succeeds', t => {
  const app = installation(t);
  app.ok(start);
  const source = app.ok(['backup']);
  const interrupted = app.run(['restore', source], copyHook(app, "process.kill(process.pid, 'SIGKILL');"));
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr);
  const stage = readdirSync(app.home).find(name => name.startsWith('health.db.restoring-'));
  assert.ok(stage);
  assert.ok(app.ok(['doctor']).includes(`Staging path ${join(app.home, stage)} is safe to delete`));
  app.ok(['restore', source]);
  assert.ok(existsSync(join(app.home, stage)));
  assert.equal(app.sql(db => db.prepare(dayStart).get()?.value), '4');
});

test('the replaced main database alone keeps the latest committed WAL write', t => {
  const app = installation(t);
  app.ok(start);
  const source = app.ok(['backup']);
  const mainOnly = join(app.root, 'main-only.db');
  function standalone(file: string) {
    copyFileSync(file, mainOnly);
    const db = new DatabaseSync(mainOnly);
    try {
      return db.prepare(dayStart).get()?.value;
    } finally {
      db.close();
    }
  }
  walWrite(app, app.database, 8);
  assert.equal(standalone(app.database), '4');
  app.ok(['restore', source]);
  const archive = readdirSync(app.backups).find(name => name.startsWith('replaced-'));
  assert.ok(archive);
  assert.equal(standalone(join(app.backups, archive, 'health.db')), '8');
  assert.equal(app.sql(db => db.prepare(dayStart).get()?.value), '4');
});

test('each managed path requires its exact mode before doctor --fix and backup', async t => {
  const kinds = [
    ['home', 0o700], ['backups', 0o700], ['logs', 0o700], ['live db', 0o600],
    ['live WAL', 0o600], ['live SHM', 0o600], ['backup db', 0o600], ['backup WAL', 0o600], ['backup SHM', 0o600],
    ['replaced directory', 0o700], ['replaced db', 0o600],
  ] as const;
  for (const [kind, mode] of kinds) await t.test(kind, child => {
    const app = installation(child);
    app.ok(start);
    const source = app.ok(['backup']);
    app.ok(['restore', source]);
    const replaced = readdirSync(app.backups).find(name => name.startsWith('replaced-'));
    assert.ok(replaced);
    const archive = join(app.backups, replaced);
    const backup = app.ok(['backup']);
    const paths = {
      home: app.home, backups: app.backups, logs: join(app.home, 'logs'), 'live db': app.database,
      'live WAL': app.database + '-wal', 'live SHM': app.database + '-shm',
      'backup db': backup, 'backup WAL': backup + '-wal', 'backup SHM': backup + '-shm',
      'replaced directory': archive, 'replaced db': join(archive, 'health.db'),
    };
    const path = paths[kind];
    const badModes = mode === 0o700 ? [0o755, 0o500] : [0o644, 0o400];
    for (const [index, badMode] of badModes.entries()) {
      if (kind === 'live WAL' || kind === 'live SHM') walWrite(app, app.database, 8 + index);
      if (kind === 'backup WAL' || kind === 'backup SHM') walWrite(app, backup, 8 + index);
      chmodSync(path, badMode);
      for (const args of [['migrate'], ['backup'], ['restore', source], ['doctor']]) {
        const failure = app.refuse(args, /Permissions .*hh doctor --fix/);
        assert.ok(failure.includes(`Permissions on ${path} must be 0${mode.toString(8)}.`), failure);
      }
      assert.equal(app.ok(['doctor', '--fix']), 'Database checks passed');
      if (existsSync(path)) assert.equal(statSync(path).mode & 0o7777, mode);
      else assert.equal(app.sql(db => db.prepare(dayStart).get()?.value), String(8 + index));
      app.ok(['backup']);
    }
  });
});

function breakCheck(db: DatabaseSync): void {
  db.exec("PRAGMA ignore_check_constraints = ON; UPDATE source SET kind = 'invalid' WHERE key = 'cli'");
}

test('doctor reports database findings before watch checks and stops at the first error', t => {
  const app = installation(t);
  app.ok(start);
  app.migration('ALTER TABLE setting ADD COLUMN extra TEXT;');
  const stage = join(app.backups, '.backup-aBc123');
  mkdirSync(stage, { mode: 0o700 });
  const spool = join(app.home, 'watch-spool');
  writeFileSync(spool, '', { mode: 0o600 });
  for (const args of [['doctor'], ['doctor', '--fix']]) {
    const result = app.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected a directory at .*watch-spool/);
    assert.ok(result.stdout.includes(stage));
    assert.match(result.stdout, pendingTestMigration);
    assert.match(result.stdout, /Invariants not run because migrations are pending/);
  }

  app.sql(breakCheck);
  for (const args of [['doctor'], ['doctor', '--fix']]) {
    const result = app.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stdout, pendingTestMigration);
    assert.match(result.stderr, /integrity_check failed: CHECK constraint failed in source/);
    assert.doesNotMatch(result.stderr, /watch-spool/);
  }
});

test('doctor, verify, restore and backup detect a CHECK violation, and a corrupt snapshot blocks migrate', t => {
  const app = installation(t);
  app.ok(start);
  const image = app.ok(['backup']);
  const db = new DatabaseSync(image);
  try {
    breakCheck(db);
  } finally {
    db.close();
  }
  const violation = /integrity_check failed: CHECK constraint failed in source/;
  app.refuse(['verify', image], violation);
  app.refuse(['restore', image], violation);
  assert.equal(app.sql(db => db.prepare("SELECT kind FROM source WHERE key = 'cli'").get()?.kind), 'cli');
  app.sql(breakCheck);
  app.refuse(['doctor'], violation);
  app.refuse(['backup'], violation);
  app.migration('ALTER TABLE setting ADD COLUMN extra TEXT;');
  app.refuse(['migrate'], violation);
  assert.equal(app.sql(version), migrationVersion);
  assert.deepEqual(readdirSync(app.backups).map(name => join(app.backups, name)), [image]);
});

test('doctor detects a foreign-key violation', t => {
  const app = installation(t);
  app.ok(start);
  app.sql(db => db.exec(`
    ${observationSeed}
    PRAGMA foreign_keys = OFF;
    UPDATE observation SET metric_id = -1;
  `));
  app.refuse(['doctor'], /foreign_key_check failed in observation/);
});

for (const [description, invalid] of [
  ...invalidArchives,
  ['live observation under a deleted event', `
    INSERT INTO observation (metric_id, event_id, value_num, source_id, basis)
    VALUES ((SELECT id FROM metric WHERE key = 'body_mass'), 100, 50,
      (SELECT id FROM source WHERE key = 'cli'), 'self_report');
    UPDATE event SET deleted_at = '2000-01-02' WHERE id = 100;
  `],
] as const) {
  test(`doctor refuses ${description}`, t => {
    const app = installation(t);
    if (description.startsWith('observation day')) omitObservationDayCheck(app);
    app.ok(start);
    app.sql(db => {
      insertMeal(db);
      db.exec(invalid);
    });
    app.refuse(['doctor'], new RegExp(`Invariant failed: ${description}`));
  });
}
