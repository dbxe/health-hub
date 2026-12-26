import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  accessSync, constants, createReadStream, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import z from 'zod';
import { backup, verify } from './db.ts';
import { operationLog } from './operations.ts';
import { privatePath } from './private-storage.ts';
import { storage } from './storage.ts';

const absolute = z.string().refine(isAbsolute);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const snapshotName = z.string().regex(/^daily-\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\.db$/);
const configSchema = z.strictObject({
  repository: z.string().regex(/^rclone:[A-Za-z0-9_ -]+:[^:\u0000\r\n]+$/),
  restic: absolute,
  rclone: absolute,
  rclone_config: absolute,
  password_file: absolute,
  extra_directories: z.array(absolute).optional(),
});
const stateSchema = z.strictObject({
  due: z.string().regex(/^\d{4}-\d\d-\d\d$/),
  local: snapshotName,
  remote: z.object({ destination: sha256, id: sha256, retained: z.boolean() }).optional(),
});
type Config = z.infer<typeof configSchema>;
type State = z.infer<typeof stateSchema>;

function privateFile(path: string): string {
  privatePath(path, 0o600, false);
  return realpathSync(path);
}

function dayDue(now: Date): string {
  const due = new Date(now);
  if (now.getHours() * 60 + now.getMinutes() < 330) due.setDate(due.getDate() - 1);
  return [due.getFullYear(), due.getMonth() + 1, due.getDate()].map(value => String(value).padStart(2, '0')).join('-');
}

function saveState(file: string, state: State): void {
  const temporary = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function launchRestic(config: Config, args: string[]) {
  // The CLI parses -o as CSV, then the rclone backend splits the program into arguments.
  const command = JSON.stringify(config.rclone);
  const rcloneOption = '"rclone.program=' + command.replaceAll('"', '""') + '"';
  return spawn(config.restic, [
    '-r', config.repository, '--password-file', config.password_file, '--no-cache', '-o', rcloneOption, ...args,
  ], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', TZ: process.env.TZ, RCLONE_CONFIG: config.rclone_config },
  });
}

async function resticOutput<T>(config: Config, args: string[], read: (stdout: Readable) => Promise<T>): Promise<T> {
  const child = launchRestic(config, args);
  const closed = once(child, 'close');
  const [output, [status]] = await Promise.all([read(child.stdout), closed]);
  if (status !== 0) throw new Error('restic job failed.');
  return output;
}

function runRestic(config: Config, args: string[]): Promise<string | undefined> {
  return resticOutput(config, args, async stdout => {
    let id: string | undefined;
    for await (const line of createInterface({ input: stdout, crlfDelay: Infinity })) {
      try {
        const message: unknown = JSON.parse(line);
        const summary = z.object({ message_type: z.literal('summary'), snapshot_id: sha256 }).safeParse(message);
        if (summary.success) id = summary.data.snapshot_id;
      } catch { /* Only a validated snapshot ID belongs in state or logs. */ }
    }
    return id;
  });
}

async function resticJson(config: Config, args: string[]): Promise<unknown> {
  const output = await resticOutput(config, args, async stdout => {
    const chunks: Buffer[] = [];
    for await (const chunk of stdout) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  });
  return JSON.parse(output) as unknown;
}

const resticIdentity = z.object({ id: sha256 });

async function snapshotExists(config: Config, id: string): Promise<boolean> {
  const snapshots = z.array(resticIdentity).parse(await resticJson(config, ['snapshots', '--json']));
  return snapshots.some(snapshot => snapshot.id === id);
}

async function digest(stream: Readable): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function hasVerifiedImage(config: Config, id: string, file: string, expected: string): Promise<boolean> {
  try {
    return (await resticOutput(config, ['dump', id, file], digest)) === expected;
  } catch {
    return false;
  }
}

function verifiedLocal(file: string): boolean {
  try {
    verify(file);
    return true;
  } catch {
    // Retention considers only published daily names. Preserve a failed image separately.
    if (lstatSync(file, { throwIfNoEntry: false })) {
      renameSync(file, join(dirname(file), `invalid-${randomUUID()}-${basename(file)}`));
    }
    return false;
  }
}

export async function nightlyBackup(configPath: string | undefined, now = new Date()): Promise<void> {
  const paths = storage();
  const log = operationLog(paths.home, 'nightly.log');
  const file = join(paths.backups, 'nightly.json');
  const due = dayDue(now);
  const localLog = log.start('nightly-local');
  let state: State;
  try {
    const previous = lstatSync(file, { throwIfNoEntry: false })
      ? stateSchema.parse(JSON.parse(readFileSync(privateFile(file), 'utf8')))
      : undefined;
    if (previous && previous.due >= due && verifiedLocal(join(paths.backups, previous.local))) {
      state = previous;
      localLog('already-completed', 0);
    } else {
      const snapshot = backup('daily');
      if (!verifiedLocal(snapshot)) throw new Error('Daily snapshot failed verification.');
      state = { due, local: basename(snapshot) };
      saveState(file, state);
      localLog('verified', 1);
    }
  } catch {
    localLog('failed', 0);
    throw new Error('Nightly local backup failed. Inspect the private archive and backup files.');
  }
  if (configPath === undefined) return;

  const remoteLog = log.start('nightly-offsite');
  try {
    if (!isAbsolute(configPath)) throw new Error('Expected absolute backup configuration path.');
    const configFile = privateFile(configPath);
    const config = configSchema.parse(JSON.parse(readFileSync(configFile, 'utf8')));
    privateFile(config.rclone_config);
    privateFile(config.password_file);
    for (const executable of [config.restic, config.rclone]) accessSync(executable, constants.X_OK);
    const destination = resticIdentity.parse(await resticJson(config, ['cat', 'config'])).id;
    const snapshot = join(paths.backups, state.local);
    const expected = await digest(createReadStream(snapshot));
    const previous = state.remote;
    if (previous?.destination === destination && await snapshotExists(config, previous.id)
        && await hasVerifiedImage(config, previous.id, snapshot, expected)) {
      remoteLog('already-completed', 1, previous.id);
    } else {
      const inputs = [snapshot, ...(config.extra_directories ?? [])];
      const id = await runRestic(config, ['backup', '--json', '--', ...inputs]);
      if (!id || !await hasVerifiedImage(config, id, snapshot, expected)) throw new Error('Off-site snapshot failed verification.');
      state.remote = { destination, id, retained: false };
      saveState(file, state);
      remoteLog('saved', inputs.length, id);
    }
    if (state.remote && !state.remote.retained) {
      const retentionLog = log.start('nightly-offsite-retention');
      try {
        await runRestic(config, ['forget', '--group-by', '', '--keep-daily', '14', '--keep-monthly', 'unlimited', '--prune', '--json']);
        if (!await snapshotExists(config, state.remote.id)) throw new Error('Retention removed the verified snapshot.');
        state.remote.retained = true;
        saveState(file, state);
        retentionLog('completed', 1);
      } catch (error) {
        retentionLog('failed', 0);
        throw error;
      }
    }
  } catch {
    remoteLog('failed', 0);
    throw new Error('Nightly off-site backup or retention failed. The verified local snapshot is available.');
  }
}
