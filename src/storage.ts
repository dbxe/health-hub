import { randomUUID } from 'node:crypto';
import {
  chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, readdirSync,
  realpathSync, renameSync, rmSync, rmdirSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { checkPrivatePath, dataHome, isErrorCode, privatePath } from './private-storage.ts';

export type Storage = { home: string; database: string; backups: string };
export const authorizationDatabase = 'authorization.db';
export const operationalLogs = ['operations.log', 'nightly.log'] as const;
export const logGenerations = 5;
export type BackupKind = 'daily' | 'pre-migrate' | 'pre-import';

const sidecars = ['-wal', '-shm'];
const databaseFiles = ['health.db', 'health.db-wal', 'health.db-shm'];
const restoreStage = /^health\.db\.restoring-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-(?:journal|wal|shm))?$/;
const backupStage = /^\.backup-[A-Za-z0-9]{6}$/;
export function storagePaths(): Storage {
  const home = dataHome();
  return { home, database: join(home, 'health.db'), backups: join(home, 'backups') };
}

function checkManagedFile(path: string, fix: boolean): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) checkPrivatePath(path, info, 0o600, fix);
}

function checkAuthorizationStorage(home: string, fix: boolean): void {
  const auth = join(home, 'auth');
  const info = lstatSync(auth, { throwIfNoEntry: false });
  if (!info) return;
  const files = ['', '-wal', '-shm', '-journal'].map(suffix => join(auth, authorizationDatabase + suffix));
  if (info.isDirectory()) {
    try {
      // A watch-only auth directory is checked by the receiver's own spool policy.
      if (!files.some(file => lstatSync(file, { throwIfNoEntry: false }))) return;
    } catch (error) {
      if (!isErrorCode(error, 'EACCES')) throw error;
    }
  }
  checkPrivatePath(auth, info, 0o700, fix);
  for (const file of files) checkManagedFile(file, fix);
}

export function checkStorage({ home, backups }: Storage, { create = false, fix = false } = {}): void {
  if (create) mkdirSync(home, { mode: 0o700, recursive: true });
  privatePath(home, 0o700, fix);
  for (const dir of [backups, join(home, 'logs')]) {
    if (create || fix) mkdirSync(dir, { mode: 0o700, recursive: true });
    privatePath(dir, 0o700, fix);
  }
  for (const name of databaseFiles) {
    checkManagedFile(join(home, name), fix);
  }
  checkAuthorizationStorage(home, fix);
  for (const name of operationalLogs) {
    for (let index = 0; index < logGenerations; index++) {
      checkManagedFile(join(home, 'logs', index ? `${name}.${index}` : name), fix);
    }
  }
  checkManagedFile(join(backups, 'nightly.json'), fix);
  for (const name of readdirSync(backups)) {
    const path = join(backups, name);
    if (name.startsWith('replaced-')) {
      privatePath(path, 0o700, fix);
      for (const file of readdirSync(path)) privatePath(join(path, file), 0o600, fix);
    } else if (name.includes('.db')) {
      privatePath(path, 0o600, fix);
    }
  }
}

export function storage({ create = false } = {}): Storage {
  const paths = storagePaths();
  checkStorage(paths, { create });
  return paths;
}

export function requireBackupFile(file: string): string {
  const path = realpathSync.native(file);
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file at ${path}`);
  for (const suffix of sidecars) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
      throw new Error(`Backup must be a standalone database file: ${path} has a ${suffix} file`);
    }
  }
  return path;
}

function timestampedPath(dir: string, prefix: string, suffix: string, create: (path: string) => void): string {
  const start = Date.now();
  for (let time = start; ; time++) {
    const path = join(dir, `${prefix}-${new Date(time).toISOString()}${suffix}`);
    try {
      create(path);
      return path;
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST')) throw error;
    }
  }
}

export function publishBackup(dir: string, kind: BackupKind, staged: string): string {
  return timestampedPath(dir, kind, '.db', path => linkSync(staged, path));
}

function directoryEntries(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(path, { withFileTypes: true }) : [];
}

export function* stagingFiles(paths: Storage): Iterable<string> {
  if (!lstatSync(paths.home, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(paths.home, { withFileTypes: true })) {
    if (entry.isFile() && restoreStage.test(entry.name)) yield join(paths.home, entry.name);
  }
  for (const entry of directoryEntries(paths.backups)) {
    if (entry.isDirectory() && backupStage.test(entry.name)) yield join(paths.backups, entry.name);
  }
}

export function pruneBackups(dir: string): void {
  const cutoff = Date.now() - 90 * 86_400_000;
  const months = new Set<string>();
  const daily: string[] = [];
  const preImport: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const match = /^(daily|pre-migrate|pre-import)-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\.db$/.exec(name);
    if (!match?.[2] || Number.isNaN(Date.parse(match[2]))) continue;
    if (match[1] === 'daily') daily.push(name);
    else if (match[1] === 'pre-import') preImport.push(name);
    else if (Date.parse(match[2]) < cutoff) rmSync(join(dir, name), { force: true });
  }
  for (const name of preImport.slice(0, Math.max(0, preImport.length - 20))) {
    rmSync(join(dir, name), { force: true });
  }
  for (const [index, name] of daily.entries()) {
    const month = name.slice('daily-'.length, 'daily-YYYY-MM'.length);
    if (months.has(month) && index < daily.length - 14) rmSync(join(dir, name), { force: true });
    months.add(month);
  }
}

export function replaceDatabase<T>(paths: Storage, source: string, check: (copy: string) => T, activate: () => void): T {
  const copy = join(paths.home, `health.db.restoring-${randomUUID()}`);
  writeFileSync(copy, '', { mode: 0o600, flag: 'wx' });
  const moved: string[] = [];
  let replaced: string | undefined;
  let installed = false;
  try {
    copyFileSync(source, copy);
    chmodSync(copy, 0o600);
    const result = check(copy);

    const existing = databaseFiles.filter(name => lstatSync(join(paths.home, name), { throwIfNoEntry: false }));
    if (existing.length > 0) {
      replaced = timestampedPath(paths.backups, 'replaced', '', path => mkdirSync(path, { mode: 0o700 }));
      for (const name of existing) {
        renameSync(join(paths.home, name), join(replaced, name));
        moved.push(name);
      }
    }
    renameSync(copy, paths.database);
    installed = true;
    activate();
    return result;
  } catch (error) {
    try {
      if (installed) discardDatabase(paths.database);
      if (replaced) {
        for (const name of moved.reverse()) renameSync(join(replaced, name), join(paths.home, name));
        rmdirSync(replaced);
      }
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `Restore failed and could not move back ${replaced}: ${error}; ${rollbackError}`);
    } finally {
      discardDatabase(copy);
    }
    throw error;
  }
}

export function discardDatabase(path: string): void {
  for (const suffix of ['', ...sidecars]) rmSync(path + suffix, { force: true });
}
