import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPrivatePath, isErrorCode, privatePath } from './private-storage.ts';

const digestName = /^[0-9a-f]{64}$/;
const isTemporary = (name: string) => name.startsWith('.tmp-');

export function watchPaths(home: string) {
  const auth = join(home, 'auth');
  const spool = join(home, 'watch-spool');
  return { home, auth, key: join(auth, 'watch-hmac'), spool, raw: join(spool, 'raw') };
}

type WatchPaths = ReturnType<typeof watchPaths>;
type KeyPath = 'auth' | 'auth/watch-hmac';
type RequiredMode = '0700' | '0600';

function receiverPathMessage(path: string, mode: RequiredMode, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (isErrorCode(error, 'PRIVATE_PATH_MODE')) return message;
  return `${message}. Required mode for ${path} is ${mode}.`;
}

function checkReceiverPath(path: string, mode: RequiredMode, check: () => void): void {
  try {
    check();
  } catch (error) {
    throw new Error(receiverPathMessage(path, mode, error), { cause: error });
  }
}

export class WatchKeyError extends Error {
  readonly keyPath: KeyPath;
  readonly requiredMode: RequiredMode;

  constructor(keyPath: KeyPath, path: string, cause: unknown) {
    const mode = keyPath === 'auth' ? '0700' : '0600';
    const unreadable = keyPath === 'auth/watch-hmac' && (isErrorCode(cause, 'EACCES') || isErrorCode(cause, 'EPERM'));
    super(unreadable ? `Cannot read watch HMAC key at ${path}. Required mode is 0600.`
      : receiverPathMessage(path, mode, cause), { cause });
    this.keyPath = keyPath;
    this.requiredMode = mode;
  }
}

export function readWatchKey(paths: WatchPaths): string {
  let keyPath: KeyPath = 'auth';
  try {
    privatePath(paths.auth, 0o700, false, '');
    keyPath = 'auth/watch-hmac';
    const fd = openSync(paths.key, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      checkPrivatePath(paths.key, fstatSync(fd), 0o600, false, '');
      const key = readFileSync(fd, 'utf8').trim();
      if (!digestName.test(key)) {
        throw Object.assign(new Error(`Watch HMAC key at ${paths.key} must contain 64 lowercase hex characters`), {
          code: 'WATCH_KEY_FORMAT',
        });
      }
      return key;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw new WatchKeyError(keyPath, keyPath === 'auth' ? paths.auth : paths.key, error);
  }
}

function checkSpoolFiles(raw: string, check: (path: string, info: Stats) => void): { count: number; newest: Date | null } {
  let count = 0;
  let newest: Date | null = null;
  for (const name of readdirSync(raw)) {
    const final = digestName.test(name);
    if (!final && !isTemporary(name)) continue;
    const path = join(raw, name);
    // The receiver can publish or remove entries while doctor scans the spool.
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    check(path, info);
    if (!final) continue;
    count++;
    if (newest === null || info.mtime > newest) newest = info.mtime;
  }
  return { count, newest };
}

export function watchSpoolStatus(home: string, fix: boolean): ReturnType<typeof checkSpoolFiles> | undefined {
  const paths = watchPaths(home);
  if (!lstatSync(paths.spool, { throwIfNoEntry: false })) return;
  if (lstatSync(paths.auth, { throwIfNoEntry: false })) {
    privatePath(paths.auth, 0o700, fix);
    if (lstatSync(paths.key, { throwIfNoEntry: false })) privatePath(paths.key, 0o600, fix);
  }
  privatePath(paths.spool, 0o700, fix);
  if (!lstatSync(paths.raw, { throwIfNoEntry: false })) return { count: 0, newest: null };
  privatePath(paths.raw, 0o700, fix);
  return checkSpoolFiles(paths.raw, (path, info) => checkPrivatePath(path, info, 0o600, fix));
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function prepareWatchSpool(paths: WatchPaths): Promise<void> {
  checkReceiverPath(paths.home, '0700', () => privatePath(paths.home, 0o700, false, ''));
  readWatchKey(paths);
  for (const path of [paths.spool, paths.raw]) {
    checkReceiverPath(path, '0700', () => {
      mkdirSync(path, { mode: 0o700, recursive: true });
      privatePath(path, 0o700, false, '');
    });
  }
  for (const name of readdirSync(paths.raw)) {
    if (isTemporary(name)) await unlink(join(paths.raw, name));
  }
  checkSpoolFiles(paths.raw, (path, info) =>
    checkReceiverPath(path, '0600', () => checkPrivatePath(path, info, 0o600, false, '')));
  // Persist the newly created directory entries before acknowledging deliveries.
  for (const path of [paths.raw, paths.spool, paths.home]) await syncDirectory(path);
}

export async function* readWatchBodies(paths: WatchPaths): AsyncIterable<Buffer> {
  for (const path of [paths.home, paths.spool, paths.raw]) privatePath(path, 0o700, false, '');
  const listed = readdirSync(paths.raw).filter(name => digestName.test(name)).sort();
  for (const name of listed) {
    const path = join(paths.raw, name);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      checkPrivatePath(path, await file.stat(), 0o600, false, '');
      const body = await file.readFile();
      if (createHash('sha256').update(body).digest('hex') !== name) {
        throw Object.assign(new Error('Watch spool digest mismatch'), { code: 'WATCH_DIGEST_MISMATCH' });
      }
      yield body;
    } finally {
      await file.close();
    }
  }
}

export async function storeWatchBody(raw: string, body: Buffer): Promise<void> {
  const final = join(raw, createHash('sha256').update(body).digest('hex'));
  const temp = join(raw, `.tmp-${randomUUID()}`);
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(body);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temp, final);
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST')) throw error;
      privatePath(final, 0o600, false, '');
    }
    await unlink(temp);
  } catch (error) {
    try {
      await unlink(temp);
    } catch (cleanupError) {
      if (!isErrorCode(cleanupError, 'ENOENT')) {
        throw new AggregateError([error, cleanupError], 'Watch spool write and cleanup failed');
      }
    }
    throw error;
  }
  await syncDirectory(raw);
}
