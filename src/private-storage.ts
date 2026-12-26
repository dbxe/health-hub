import { chmodSync, lstatSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const doctorHint = ' Run hh doctor --fix for the data directory.';

function canonicalPath(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  return join(canonicalPath(dirname(path)), basename(path));
}

export function dataHome(configured = process.env.HEALTH_HUB_HOME): string {
  const home = resolve(configured || join(homedir(), '.health-hub'));
  const fromRepository = relative(repository, canonicalPath(home));
  if (!isAbsolute(fromRepository) && fromRepository !== '..' && !fromRepository.startsWith(`..${sep}`)) {
    throw new Error('HEALTH_HUB_HOME must be outside the repository');
  }
  return home;
}

export function checkPrivatePath(path: string, info: Stats, mode: number, fix: boolean, hint = doctorHint): void {
  if (mode === 0o700 ? !info.isDirectory() : !info.isFile()) {
    const kind = mode === 0o700 ? 'directory' : 'regular file';
    throw Object.assign(new Error(`Expected a ${kind} at ${path}`), { code: 'PRIVATE_PATH_TYPE' });
  }
  if (process.getuid && info.uid !== process.getuid()) {
    throw Object.assign(new Error(`Must be owned by the current user: ${path}`), { code: 'PRIVATE_PATH_OWNER' });
  }
  if ((info.mode & 0o7777) === mode) return;
  if (fix) chmodSync(path, mode);
  else throw Object.assign(
    new Error(`Permissions on ${path} must be 0${mode.toString(8)}.${hint}`), { code: 'PRIVATE_PATH_MODE' },
  );
}

export function privatePath(path: string, mode: number, fix: boolean, hint?: string): void {
  checkPrivatePath(path, lstatSync(path), mode, fix, hint);
}

export function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
