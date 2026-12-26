import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { init, restore, verify } from '../src/db.ts';
import { nightlyBackup } from '../src/nightly-backup.ts';
import { operationLog } from '../src/operations.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-nightly-'));
  const home = join(root, 'archive');
  const originalHome = process.env.HEALTH_HUB_HOME;
  const oldUmask = process.umask(0o077);
  process.env.HEALTH_HUB_HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HEALTH_HUB_HOME;
    else process.env.HEALTH_HUB_HOME = originalHome;
    process.umask(oldUmask);
    rmSync(root, { recursive: true, force: true });
  });
  init('UTC', 4);
  const backups = join(home, 'backups');
  const logs = join(home, 'logs');
  const daily = () => readdirSync(backups).filter(file => file.startsWith('daily-'));
  const config = join(root, 'config.json');
  const rclone_config = join(root, 'rclone.conf');
  const password_file = join(root, 'restic-password');
  const repository = 'rclone:synthetic:repository';
  const originalDir = join(root, 'synthetic originals');
  mkdirSync(originalDir);
  const original = join(originalDir, 'original.csv');
  const nested = join(originalDir, 'nested');
  mkdirSync(nested);
  const attachment = join(nested, 'attachment.txt');
  const unlisted = join(root, 'not-backed-up.csv');
  const content = randomBytes(48).toString('hex');
  const write = (path: string, value: string) => writeFileSync(path, value, { mode: 0o600 });
  write(rclone_config, `[synthetic]\ntype = alias\nremote = ${join(root, 'remote')}\n`);
  write(password_file, randomBytes(32).toString('hex') + '\n');
  write(original, content);
  write(attachment, 'nested synthetic original');
  write(unlisted, 'unlisted');
  const due = new Date(2026, 11, 9, 5, 30);
  return { root, home, backups, logs, daily, config, repository, password_file, rclone_config,
    originalDir, original, attachment, unlisted, content, due, write };
}

test('nightly local snapshot verifies, catches up at login once and rotates private logs', async t => {
  const f = fixture(t);
  mkdirSync(join(f.home, 'watch-spool'), { mode: 0o700 });
  const logFile = join(f.logs, 'nightly.log');
  for (let index = 0; index < 5; index++) f.write(index ? logFile + '.' + index : logFile, 'x'.repeat(5 * 1024 * 1024));
  operationLog(f.home, 'nightly.log').start('test')('completed', 1);
  assert.equal(readdirSync(f.logs).filter(name => name.startsWith('nightly.log')).length, 5);
  const login = new Date(2026, 11, 10, 4);
  await nightlyBackup(undefined, login);
  await nightlyBackup(undefined, login);
  assert.equal(f.daily().length, 1);
  await nightlyBackup(undefined, new Date(2026, 11, 10, 5, 29));
  assert.equal(f.daily().length, 1);
  await nightlyBackup(undefined, new Date(2026, 11, 10, 5, 30));
  assert.equal(f.daily().length, 2);
  for (const file of f.daily()) {
    const snapshot = join(f.backups, file);
    assert.deepEqual(verify(snapshot), []);
    assert.equal(statSync(snapshot).mode & 0o777, 0o600);
  }
  for (const file of readdirSync(f.logs)) assert.equal(statSync(join(f.logs, file)).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.backups, 'nightly.json')).mode & 0o777, 0o600);
  const log = readFileSync(logFile, 'utf8');
  assert.match(log, /"operation":"nightly-local"/);
  assert.match(log, /"result":"verified"/);
  assert.match(log, /"result":"already-completed"/);
});

test('off-site job sends only its verified daily and approved originals, and retries each stage', async t => {
  const f = fixture(t);
  const restic = join(f.root, 'recording-restic');
  const trace = join(f.root, 'arguments');
  const mode = join(f.root, 'failure-mode');
  const id = randomBytes(32).toString('hex');
  const repositoryId = randomBytes(32).toString('hex');
  writeFileSync(restic, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n');
const failure = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
if (args.includes(failure)) process.exit(1);
if (args.includes('cat')) console.log(JSON.stringify({id:${JSON.stringify(repositoryId)}}));
if (args.includes('snapshots')) console.log(JSON.stringify([{id:${JSON.stringify(id)}}]));
if (args.includes('dump')) process.stdout.write(fs.readFileSync(args.at(-1)));
if (args.includes('backup')) {
  console.log(JSON.stringify({message_type: 'status', current_files:[${JSON.stringify(f.unlisted)}]}));
  console.log(JSON.stringify({message_type:'summary', snapshot_id:${JSON.stringify(id)}}));
}
`, { mode: 0o700 });
  f.write(mode, 'backup');
  const extraDirectories = [f.originalDir + '/.', join(f.root, 'second originals')];
  mkdirSync(extraDirectories[1]!);
  const config = {
    repository: f.repository, restic, rclone: '/usr/bin/true',
    rclone_config: f.rclone_config, password_file: f.password_file, extra_directories: extraDirectories,
  };
  f.write(f.config, JSON.stringify(config));
  await assert.rejects(nightlyBackup(f.config, f.due), /verified local snapshot is available/);
  assert.equal(f.daily().length, 1);
  f.write(mode, 'forget');
  await assert.rejects(nightlyBackup(f.config, f.due), /verified local snapshot is available/);
  assert.equal(f.daily().length, 1);
  f.write(mode, 'none');
  await nightlyBackup(f.config, f.due);
  await nightlyBackup(f.config, f.due);
  assert.equal(f.daily().length, 1);
  const allCalls = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  const calls = allCalls.filter(args => args.includes('backup') || args.includes('forget'));
  assert.equal(calls.length, 4);
  assert.equal(allCalls.filter(args => args.includes('dump')).length, 3);
  for (const args of calls.slice(0, 2)) {
    const names = args.slice(args.indexOf('--') + 1);
    assert.deepEqual(names, [join(f.backups, f.daily()[0]!), ...extraDirectories]);
    assert.ok(!args.includes(f.unlisted));
    assert.ok(!args.includes(join(f.home, 'health.db')));
  }
  for (const args of calls.slice(2)) {
    assert.deepEqual(args.slice(args.indexOf('forget')), [
      'forget', '--group-by', '', '--keep-daily', '14', '--keep-monthly', 'unlimited', '--prune', '--json',
    ]);
  }
  const log = readFileSync(join(f.logs, 'nightly.log'), 'utf8');
  assert.match(log, new RegExp(id));
  for (const hidden of [f.content, f.password_file, f.rclone_config, f.originalDir, f.original, f.unlisted, f.repository]) {
    assert.ok(!log.includes(hidden), hidden);
  }
  f.write(f.original, 'changed outside archive');
  await nightlyBackup(f.config, new Date(2026, 11, 10, 5, 30));
  assert.equal(f.daily().length, 2);
  const backups = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    .filter(args => args.includes('backup'));
  assert.equal(backups().length, 3);
  assert.deepEqual(backups().at(-1)?.slice(-2), extraDirectories);

  const { extra_directories, ...dailyOnly } = config;
  f.write(f.config, JSON.stringify(dailyOnly));
  await nightlyBackup(f.config, new Date(2026, 11, 11, 5, 30));
  const last = backups().at(-1)!;
  assert.deepEqual(last.slice(last.indexOf('--') + 1), [join(f.backups, f.daily().sort().at(-1)!)]);
});

test('pinned restic and rclone restore an isolated recovery point with exactly the allowed files', {
  skip: !process.env.HH_TEST_RESTIC || !process.env.HH_TEST_RCLONE,
}, async t => {
  const f = fixture(t);
  const restic = process.env.HH_TEST_RESTIC!;
  const rclone = process.env.HH_TEST_RCLONE!;
  const config = {
    repository: f.repository, restic, rclone, rclone_config: f.rclone_config, password_file: f.password_file,
    extra_directories: [f.originalDir],
  };
  const resticArgs = ['-r', f.repository, '--no-cache', '--password-file', f.password_file, '-o', 'rclone.program=' + rclone];
  const execRestic = (...args: string[]) => execFileSync(restic, [...resticArgs, ...args], {
    env: { PATH: '/usr/bin:/bin', RCLONE_CONFIG: f.rclone_config }, encoding: 'utf8',
  });
  execRestic('init');
  f.write(f.config, JSON.stringify(config));
  mkdirSync(join(f.home, 'auth'));
  f.write(join(f.home, 'auth', 'authorization.db'), 'synthetic auth data to exclude');
  mkdirSync(join(f.home, 'watch-spool'));
  f.write(join(f.home, 'watch-spool', 'synthetic.json'), '{}');
  const archive = new DatabaseSync(join(f.home, 'health.db'));
  archive.exec('CREATE TABLE synthetic_backup_probe (marker TEXT NOT NULL) STRICT');
  archive.prepare('INSERT INTO synthetic_backup_probe VALUES (?)').run(f.content);
  archive.close();
  await nightlyBackup(f.config, f.due);

  const destination = join(f.root, 'restore');
  mkdirSync(destination, { mode: 0o700 });
  execRestic('restore', 'latest', '--target', destination, '--verify');
  const files = readdirSync(destination, { recursive: true, encoding: 'utf8' }).filter(path => lstatSync(join(destination, path)).isFile());
  assert.deepEqual(files.map(path => basename(path)).sort(), [f.daily()[0]!, 'attachment.txt', 'original.csv'].sort());
  for (const original of [f.original, f.attachment]) {
    const restored = files.find(path => basename(path) === basename(original));
    assert.ok(restored);
    assert.deepEqual(readFileSync(join(destination, restored)), readFileSync(original));
  }
  const snapshot = files.find(file => basename(file) === f.daily()[0]);
  assert.ok(snapshot);
  const file = join(destination, snapshot);
  assert.deepEqual(verify(file), []);
  const recovered = join(f.root, 'recovered-archive');
  process.env.HEALTH_HUB_HOME = recovered;
  init('UTC', 4);
  assert.deepEqual(restore(file), []);
  const db = new DatabaseSync(join(recovered, 'health.db'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT marker FROM synthetic_backup_probe').get()?.marker, f.content); }
  finally { db.close(); }
  assert.ok(!lstatSync(join(recovered, 'auth'), { throwIfNoEntry: false }));

  // The same remote name and config file can refer to a different initialized repository.
  process.env.HEALTH_HUB_HOME = f.home;
  const moved = join(f.root, 'new remote');
  f.write(f.rclone_config, `[synthetic]
type = alias
remote = ${moved}
`);
  execRestic('init');
  await nightlyBackup(f.config, f.due);
  const snapshots = () => JSON.parse(execRestic('snapshots', '--json')) as { id: string }[] | null;
  const second = snapshots();
  assert.equal(second?.length, 1);
  assert.ok(second?.[0]?.id);
  // A remembered snapshot ID in the same repository is insufficient if its snapshot was removed.
  execRestic('forget', second[0].id);
  await nightlyBackup(f.config, f.due);
  const repaired = snapshots();
  assert.equal(repaired?.length, 1);
  assert.notEqual(repaired?.[0]?.id, second[0].id);

});

test('a same-slot retry verifies the local image and replaces a damaged snapshot', async t => {
  const f = fixture(t);
  await nightlyBackup(undefined, f.due);
  const damaged = join(f.backups, f.daily()[0]!);
  f.write(damaged, 'corrupt database');
  assert.throws(() => verify(damaged));
  await nightlyBackup(undefined, f.due);
  const replacement = f.daily().find(name => join(f.backups, name) !== damaged);
  assert.ok(replacement);
  assert.deepEqual(verify(join(f.backups, replacement)), []);
});

test('nightly and service logs use independent private rotation files', async t => {
  const f = fixture(t);
  operationLog(f.home).start('/mcp')('200', 1);
  await nightlyBackup(undefined, f.due);
  assert.doesNotMatch(readFileSync(join(f.logs, 'operations.log'), 'utf8'), /nightly-local/);
  const nightly = join(f.logs, 'nightly.log');
  assert.match(readFileSync(nightly, 'utf8'), /nightly-local/);
  assert.equal(statSync(nightly).mode & 0o777, 0o600);
});

test('monthly retention keeps the verified replacement for a damaged first daily', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T12:00:00Z') });
  await nightlyBackup(undefined);
  const damaged = f.daily()[0]!;
  f.write(join(f.backups, damaged), 'corrupt database');
  assert.throws(() => verify(join(f.backups, damaged)));

  t.mock.timers.tick(1000);
  await nightlyBackup(undefined);
  const replacement = f.daily().find(name => name !== damaged);
  assert.ok(replacement);
  for (let day = 0; day < 14; day++) {
    t.mock.timers.tick(86_400_000);
    await nightlyBackup(undefined);
  }

  assert.ok(f.daily().includes(replacement), 'the verified first daily must survive the rolling window');
  assert.ok(!f.daily().includes(damaged));
  assert.equal(f.daily().length, 15);
  for (const snapshot of f.daily()) assert.deepEqual(verify(join(f.backups, snapshot)), []);
});
