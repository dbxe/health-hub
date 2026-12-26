import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { HealthHub } from '../src/core.ts';
import { openServiceDatabase } from '../src/db.ts';
import type { importWatch } from '../src/adapters/watch-import.ts';

type WatchResult = Awaited<ReturnType<typeof importWatch>>;
type Row = Record<string, unknown>;
type LoggedResult = WatchResult & { logs: Row[] };

const day = '2061-02-04';
const next = '2061-02-05';
const later = '2061-02-06';
const stamp = (date: string, time: string) => `${date}T${time}Z`;
const id = (n: number) => `12345678-0000-4000-8000-${String(n).padStart(12, '0')}`;
const writer = 'com.fitbit.FitbitMobile';
const other = 'example.fixture.activity';
const sourceKey = (type: string, n: number) => JSON.stringify([type, writer, id(n)]);
const watchPath = resolve('src/adapters/watch.ts');
const metadata = {
  last_modified: stamp(next, '13:00:00.123'),
  recording_method: 'unknown',
  device: { model: 'fixture', type: 'watch' },
};
const diagnostics = {
  sleep: {
    permission_granted: true, raw_record_count: 0, filtered_record_count: 0, page_count: 0, own_records_skipped: 0,
    read_from: stamp(day, '00:00:00'), last_sync: null, min_time: null, max_time: null,
    raw_min_time: null, raw_max_time: null, raw_latest_modified_time: null, error: null, lookback_gap_from: null,
  },
};

function envelope(sequence: number, series: Row, timezone = 'Etc/UTC') {
  return {
    source: 'health_connect', timestamp: stamp(next, '13:30:00.123456'), app_version: '1.36.0',
    timezone, sequence, _diagnostics: diagnostics, ...series,
  };
}

function sleep(n: number, end: string, duration: number, stages?: Row[], revision = metadata.last_modified) {
  return { uuid: id(n), source: writer, session_end_time: end, duration_seconds: duration, stages,
    metadata: { ...metadata, last_modified: revision, client_record_id: `fixture-sleep-${n}`, client_record_version: 1,
      start_zone_offset: '+00:00', end_zone_offset: '+00:00' } };
}

function exercise(n: number, method: string | undefined, fields: Row = {}) {
  return { uuid: id(n), source: writer, start_time: stamp(day, '06:00:00'), end_time: stamp(day, '06:01:00'),
    duration_seconds: 60, type: '79', name: 'walking',
    metadata: { ...metadata, recording_method: method, client_record_id: `fixture-exercise-${n}`,
      client_record_version: 1, start_zone_offset: '+00:00', end_zone_offset: '+00:00' }, ...fields };
}

function point(n: number, time: string, fields: Row, meta: Row = {}, source = writer) {
  return { uuid: id(n), source, time, ...fields, metadata: { ...metadata, zone_offset: '+00:00', ...meta } };
}

function stage(start: string, end: string, duration_seconds: number, stage: string) {
  return { start_time: start, end_time: end, duration_seconds, stage };
}

function bucket(date: string, hour: string, nextHour: string, fields: Row) {
  return { bucket_start: stamp(date, `${hour}:00:00`), bucket_end: stamp(date, `${nextHour}:00:00`),
    sources: [writer], ...fields };
}

const two = (n: number) => String(n).padStart(2, '0');
const at = (hours: number, minutes: number) => stamp(next, `${two(hours)}:${two(minutes)}:00`);
const nightStages = [
  stage(at(1, 0), at(2, 20), 4800, 'light'),
  stage(at(2, 20), at(3, 0), 2400, 'deep'),
  stage(at(3, 0), at(3, 40), 2400, 'rem'),
  stage(at(3, 40), at(4, 0), 1200, 'awake'),
];

function fixture(t: TestContext, zone = 'Etc/UTC', customVocabulary = false) {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-watch-mapper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'data');
  const env = { ...process.env, HEALTH_HUB_HOME: home };
  const hh = (args: string[], preload?: string, tz?: string) => {
    const result = spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), 'src/hh.ts', ...args],
      { env: tz ? { ...env, TZ: tz } : env, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  const custom = join(root, 'vocabulary.json');
  if (customVocabulary) writeFileSync(custom, '{}');
  const init = hh(['init', '--time-zone', zone, '--day-start-hour', '4', ...(customVocabulary ? ['--vocabulary', custom] : [])]);
  assert.equal(init.status, 0, init.stderr);
  const spool = join(home, 'watch-spool');
  const raw = join(spool, 'raw');
  mkdirSync(spool, { mode: 0o700 });
  mkdirSync(raw, { mode: 0o700 });

  const publish = (payload: unknown) => {
    const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
    const name = createHash('sha256').update(body).digest('hex');
    writeFileSync(join(raw, name), body, { mode: 0o600 });
    return name;
  };
  const run = (options: { dry?: boolean; failed?: boolean; preload?: string; adapter?: string; tz?: string } = {}): LoggedResult => {
    const result = hh(['import', options.adapter ?? watchPath, ...(options.dry ? ['--dry-run'] : [])], options.preload, options.tz);
    assert.equal(result.status, options.failed ? 1 : 0, result.stdout + result.stderr);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    const logs = result.stderr.trim().split('\n').filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as Row);
    return { ...JSON.parse(result.stdout) as WatchResult, logs };
  };
  const sql = <T>(use: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(join(home, 'health.db'));
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const select = (statement: string, ...parameters: SQLInputValue[]): Row[] =>
    sql(db => db.prepare(statement).all(...parameters));
  const check = (key: string) => select('SELECT * FROM event WHERE source_key = ?', key)[0];
  const children = (key: string, includeDeleted = false) => select(`
    SELECT m.key AS metric, o.* FROM observation o JOIN metric m ON m.id = o.metric_id
    JOIN event e ON e.id = o.event_id WHERE e.source_key = ? AND (? OR o.deleted_at IS NULL) ORDER BY m.key`,
  key, Number(includeDeleted));
  const observations = () => select(`
    SELECT m.key AS metric, o.* FROM observation o JOIN metric m ON m.id = o.metric_id
    WHERE o.event_id IS NULL ORDER BY m.key, o.day, o.source_key`);
  const history = () => ({
    runs: select('SELECT * FROM import_run ORDER BY id'),
    snapshots: readdirSync(join(home, 'backups')).filter(file => file.startsWith('pre-import-')).length,
  });
  const hub = <T>(use: (hub: HealthHub) => T) => {
    const previous = process.env.HEALTH_HUB_HOME;
    process.env.HEALTH_HUB_HOME = home;
    try {
      const db = openServiceDatabase();
      try {
        return use(new HealthHub(db));
      } finally {
        db.close();
      }
    } finally {
      if (previous === undefined) delete process.env.HEALTH_HUB_HOME;
      else process.env.HEALTH_HUB_HOME = previous;
    }
  };
  const preload = (name: string, text: string) => {
    const path = join(root, name + '.mjs');
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  return { home, raw, hh, publish, run, sql, select, check, children, observations, history, hub, preload };
}

function completed(result: LoggedResult, outcome: 'preview-only' | 'committed' = 'committed') {
  assert.equal(result.outcome, outcome, JSON.stringify(result));
  assert.equal(result.operation, 'watch_import');
  assert.ok(Number.isFinite(Date.parse(result.started_at)));
  assert.ok(result.duration_ms >= 0);
  return result;
}

function failed(result: LoggedResult, phase: 'scan' | 'commit') {
  assert.equal(result.outcome, 'failed');
  assert.equal(result.phase, phase);
  assert.equal('counts' in result, false);
  assert.equal('refused' in result, false);
  assert.equal('conflicts' in result, false);
  return result;
}

for (const [title, source, extra, expected] of [
  ['an unrelated plan property is ignored', 'fixture_other', 'plan: "ordinary adapter state",', 'ordinary adapter state'],
  ['health_connect without a capability imports normally', 'health_connect', '', 'fixture default state'],
] as const) {
  test(`ordinary adapter: ${title}`, t => {
    const app = fixture(t);
    const module = app.preload(source, `
      export default {
        source: { key: ${JSON.stringify(source)}, name: 'Synthetic adapter' },
        ${extra}
        async *read(options) {
          if (options !== undefined) throw new Error('Unexpected read options');
          yield {
            type: 'observation', source_key: this.plan ?? 'fixture default state',
            data: { metric: 'body_mass', unit: 'kg', value: 51, at: '${stamp(day, '10:00:00')}', basis: 'imported' },
          };
        },
      };
    `);
    const imported = app.hh(['import', module]);
    assert.equal(imported.status, 0, imported.stderr || imported.stdout);
    const outcome: unknown = JSON.parse(imported.stdout);
    assert.deepEqual(outcome, {
      counts: [{ record_type: 'observation', day, stored: 1, changed: 0, unchanged: 0, removed: 0,
        skipped_deleted: 0, conflicts: 0, refused: 0 }],
      refused: [], conflicts: [],
    });
    assert.equal(app.observations()[0]?.source_key, expected);
    assert.equal(app.history().snapshots, 1);
    assert.equal(app.history().runs.length, 1);
    assert.doesNotMatch(imported.stderr, /watch_import|watch_mapper/);
  });
}

test('the planned import capability works without importing the loader module', t => {
  const app = fixture(t);
  const adapter = app.preload('independent-plan', `
    export default {
      source: { key: 'fixture_plan', name: 'Independent planned adapter' },
      async *read() {
        yield { type: 'observation', source_key: 'ordinary-fallback',
          data: { metric: 'body_mass', unit: 'kg', value: 51, at: '${stamp(day, '10:00:00')}', basis: 'imported' } };
      },
      async [Symbol.for('health-hub.plannedImport')](dryRun) {
        return { outcome: 'preview-only', marker: this.source.key, dryRun };
      },
    };
  `);
  const result = app.hh(['import', adapter]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { outcome: 'preview-only', marker: 'fixture_plan', dryRun: false });
  assert.deepEqual(app.history(), { runs: [], snapshots: 0 });
  assert.deepEqual(app.observations(), []);
});

test('operational stderr groups repeated refusals and conflicts without changing stdout', t => {
  const app = fixture(t);
  const nights = [1, 2].map(n => sleep(n, at(6, 30), 26100));
  app.publish(envelope(1, { sleep: nights, exercise: [exercise(3, 'active'), exercise(4, 'active')] }));
  completed(app.run());
  const nightKeys = [1, 2].map(n => sourceKey('sleep', n));
  app.hub(hub => hub.amend({ changes: nightKeys.map(key => ({
    type: 'event', id: app.check(key)?.id, set: { end: at(5, 0) },
  })) }));
  app.publish(envelope(2, { sleep: [1, 2].map(n => sleep(n, at(7, 0), 27900, undefined, stamp(next, '15:00:00'))) }));
  const adapter = app.preload('repeat-note-classes', `
    import adapter from ${JSON.stringify(pathToFileURL(watchPath).href)};
    export default { ...adapter, async plan(report) {
      const result = await adapter.plan(report);
      for (const item of result.items) {
        if (item.type === 'event' && item.data.kind === 'workout') item.data.kind = 'sleep';
      }
      return result;
    } };
  `);
  const result = completed(app.run({ adapter }), 'preview-only');
  assert.deepEqual(result.conflicts, nightKeys.map(source_key => ({
    record_type: 'event', day, source_key, reason: 'The event was edited locally',
  })));
  const exerciseKeys = [3, 4].map(n => sourceKey('exercise', n));
  assert.deepEqual(result.refused.map(note => note.source_key), exerciseKeys);
  assert.ok(result.refused.every(note => note.day === day && note.reason.includes(note.source_key!)));
  const summary = result.logs.find(log => log.operation === 'watch_import');
  assert.equal(summary?.conflict_count, 2);
  assert.equal(summary?.refused_items, 2);
  assert.deepEqual(summary?.conflicts, { 'The event was edited locally': 2 });
  assert.deepEqual(summary?.refused, { 'Source key [redacted] belongs to a different kind ([redacted], received [redacted])': 2 });
  assert.doesNotMatch(JSON.stringify(result.logs), /2061-02-0[45]|12345678-0000/);
});

test('a locally corrected night keeps its date and key out of operational stderr', t => {
  const app = fixture(t);
  const key = sourceKey('sleep', 1);
  app.publish(envelope(1, { sleep: [sleep(1, at(6, 30), 26100)] }));
  completed(app.run());
  app.hub(hub => hub.amend({ changes: [{ type: 'event', id: app.check(key)?.id, set: { end: at(5, 0) } }] }));
  app.publish(envelope(2, { sleep: [sleep(1, at(7, 0), 27900, undefined, stamp(next, '15:00:00'))] }));

  const result = completed(app.run(), 'preview-only');
  assert.deepEqual(result.conflicts, [{
    record_type: 'event', day, source_key: key, reason: 'The event was edited locally',
  }]);
  const summary = result.logs.find(log => log.operation === 'watch_import');
  assert.equal(summary?.conflict_count, 1);
  assert.deepEqual(summary?.conflicts, { 'The event was edited locally': 1 });
  assert.doesNotMatch(JSON.stringify(result.logs), /2061-02-0[45]|12345678-0000|05:00:00|07:00:00/);
  assert.equal(app.check(key)?.end_utc, at(5, 0).replace('Z', '.000Z'));
});

test('valid night stages keep fractional elapsed seconds', t => {
  const app = fixture(t);
  const split = stamp(next, '04:00:00.500000001');
  app.publish(envelope(1, { sleep: [sleep(1, at(6, 0), 10800, [
    stage(at(3, 0), split, 3600, 'light'),
    stage(split, at(6, 0), 7199, 'deep'),
  ])] }));

  const result = completed(app.run());
  assert.equal(result.mapper.exclusions.sleep, undefined);
  const children = app.children(sourceKey('sleep', 1));
  const minutes = (metric: string) => Number(children.find(child => child.metric === metric)?.value_num);
  assert.ok(Math.abs(minutes('sleep_light_min') - 60.00833333335) < 1e-10);
  assert.ok(Math.abs(minutes('sleep_deep_min') - 119.99166666665) < 1e-10);
  assert.equal(minutes('sleep_asleep_min'), 180);
});

test('a standalone measured packet is retired in a night and returns under the same ID', t => {
  const app = fixture(t);
  const packet = bucket(next, '06', '07', {
    sample_count: 3, min: 19, avg: 20, max: 21, metadata: { start_zone_offset: '+00:00' },
  });
  const packetKey = JSON.stringify(['packet', 'heart_rate_variability', '1', at(6, 0), at(7, 0)]);
  const storedPacket = () => app.observations().find(row => row.source_key === packetKey);
  app.publish(envelope(1, { _resolutions: { heart_rate_variability: '1h' }, heart_rate_variability: [packet] }));
  completed(app.run());
  const standalone = storedPacket();
  assert.equal(standalone?.deleted_at, null);
  assert.equal(standalone?.value_num, 20);

  app.publish(envelope(2, { sleep: [sleep(1, at(6, 30), 26100)] }));
  const absorbed = completed(app.run());
  const retired = storedPacket();
  assert.equal(retired?.id, standalone?.id);
  assert.ok(retired?.deleted_at);
  assert.equal(app.children(sourceKey('sleep', 1))[0]?.value_num, 20);
  assert.equal(absorbed.counts.find(row => row.record_type === 'observation' && row.day === next)?.removed, 1);

  app.publish(envelope(3, { sleep: [sleep(1, at(5, 30), 22500, undefined, stamp(next, '15:00:00'))] }));
  completed(app.run());
  assert.deepEqual([storedPacket()?.id, storedPacket()?.deleted_at, storedPacket()?.value_num], [standalone?.id, null, 20]);
  assert.deepEqual(app.children(sourceKey('sleep', 1)), []);
});

test('a live locally edited night mean cannot retire an unedited standalone reading', t => {
  const app = fixture(t);
  const nightKey = sourceKey('sleep', 1);
  const readingKey = sourceKey('heart_rate_variability', 3);
  app.publish(envelope(1, {
    sleep: [sleep(1, at(6, 30), 26100)],
    heart_rate_variability: [
      point(2, at(6, 0), { heart_rate_variability_millis: 40 }),
      point(3, at(6, 45), { heart_rate_variability_millis: 80 }),
    ],
  }));
  completed(app.run());
  const mean = app.children(nightKey)[0];
  const standalone = app.observations().find(row => row.source_key === readingKey);
  assert.equal(mean?.value_num, 40);
  assert.equal(standalone?.deleted_at, null);
  assert.equal(standalone?.value_num, 80);
  app.hub(hub => hub.amend({ changes: [{ type: 'observation', id: mean?.id, set: { value: 61, unit: 'ms' } }] }));

  app.publish(envelope(2, { sleep: [sleep(1, at(7, 0), 27900, undefined, stamp(next, '15:00:00'))] }));
  const result = completed(app.run());
  assert.equal(result.conflicts[0]?.source_key, mean?.source_key);
  assert.equal(app.children(nightKey)[0]?.value_num, 61);
  const stillLive = app.observations().find(row => row.source_key === readingKey);
  assert.deepEqual([stillLive?.id, stillLive?.deleted_at, stillLive?.value_num], [standalone?.id, null, 80]);
});

test('an unchanged night mean retires an equal-valued reading newly inside the night', t => {
  const app = fixture(t);
  const nightKey = sourceKey('sleep', 1);
  const readingKey = sourceKey('heart_rate_variability', 3);
  app.publish(envelope(1, {
    sleep: [sleep(1, at(6, 0), 28800)],
    heart_rate_variability: [
      point(2, at(1, 0), { heart_rate_variability_millis: 40 }),
      point(3, at(7, 0), { heart_rate_variability_millis: 40 }),
    ],
  }));
  completed(app.run());
  const mean = app.children(nightKey)[0];
  const standalone = app.observations().find(row => row.source_key === readingKey);
  assert.equal(mean?.value_num, 40);
  assert.equal(standalone?.deleted_at, null);

  app.publish(envelope(2, { sleep: [sleep(1, at(8, 0), 36000, undefined, stamp(next, '15:00:00'))] }));
  const result = completed(app.run());
  assert.ok(result.counts.some(row => row.record_type === 'observation' && row.unchanged === 1));
  assert.equal(app.children(nightKey)[0]?.id, mean?.id);
  assert.equal(app.children(nightKey)[0]?.value_num, 40);
  const retired = app.observations().find(row => row.source_key === readingKey);
  assert.equal(retired?.id, standalone?.id);
  assert.ok(retired?.deleted_at);
});

test('a removal-only plan commits when an ambiguous night resolves to its stored version', t => {
  const app = fixture(t);
  const night = sleep(1, at(6, 0), 28800);
  const readingKey = sourceKey('heart_rate_variability', 2);
  const standalone = () => app.observations().find(row => row.source_key === readingKey);
  app.publish(envelope(1, {
    sleep: [night], heart_rate_variability: [point(2, at(1, 0), { heart_rate_variability_millis: 40 })],
  }));
  completed(app.run());
  assert.equal(standalone(), undefined);

  app.publish(envelope(2, { sleep: [sleep(1, at(5, 0), 25200)] }));
  assert.equal(completed(app.run()).mapper.exclusions.sleep?.ambiguous_revision, 1);
  const before = standalone();
  assert.equal(before?.deleted_at, null);
  const history = app.history();

  app.publish(envelope(3, { sleep: [sleep(1, at(6, 0), 28800, undefined, stamp(next, '15:00:00'))] }));
  const preview = completed(app.run({ dry: true }), 'preview-only');
  assert.ok(preview.counts.every(row => row.stored === 0 && row.changed === 0));
  assert.equal(preview.counts.reduce((total, row) => total + row.removed, 0), 1);
  assert.equal(standalone()?.deleted_at, null);
  assert.deepEqual(app.history(), history);

  const result = completed(app.run());
  assert.deepEqual(result.counts, preview.counts);
  assert.equal(standalone()?.id, before?.id);
  assert.ok(standalone()?.deleted_at);
  assert.equal(app.history().runs.length, history.runs.length + 1);
  assert.equal(app.history().snapshots, history.snapshots + 1);
});

test('1. Spool and envelope failures leave valid peers and retained bytes intact', t => {
  const app = fixture(t);
  const { publish, raw, run, history } = app;
  publish({ source: 'health_connect', timestamp: stamp(next, '13:30:00.123456'), app_version: '1.36.0',
    test: true, message: 'fixture', writeback: { answer: 'fixture' } });
  publish(envelope(1, {}));
  publish('{');
  const duplicateKey = JSON.stringify(envelope(2, { weight: [point(13, stamp(day, '08:00:00'), { kilograms: 70 })] }));
  publish(duplicateKey.replace('"kilograms":70', '"kilograms":70,"kilogram\\u0073":71'));
  publish(envelope(-1, {}));
  publish(envelope(2, { test: true, exercise: [exercise(12, 'active')] }));
  publish(Buffer.from([0xff]));
  publish(envelope(2, { source: undefined }));
  publish(envelope(2, { app_version: undefined }));
  publish(envelope(3, { timestamp: 'invalid', exercise: [exercise(4, 'active')] }, 'Invalid/Zone'));
  publish(envelope(2, {
    app_version: '9.99.0', sleep: {}, steps: [bucket(day, '06', '07', { sample_count: 2, total: 5, complete: true })],
    exercise: [exercise(1, 'active', { source: other }), exercise(2, 'active')],
    fixture_series: [{}, {}], heart_rate: [{}], active_calories: [{}], oxygen_saturation: [{}],
  }));
  const arriving = JSON.stringify(envelope(4, { exercise: [exercise(3, 'manual')] }));
  const arrivingPath = join(raw, createHash('sha256').update(arriving).digest('hex'));
  const originals = new Map(readdirSync(raw).map(name => [name, readFileSync(join(raw, name))]));
  const hook = app.preload('arrival', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    let published = false;
    fs.open = async function(path, ...rest) {
      if (!published && String(path).startsWith(${JSON.stringify(raw + '/')})) {
        published = true;
        await fs.writeFile(${JSON.stringify(arrivingPath)}, ${JSON.stringify(arriving)}, { mode: 0o600 });
      }
      return open(path, ...rest);
    };
    syncBuiltinESMExports();
  `);
  const first = completed(run({ preload: hook }));
  assert.deepEqual([first.mapper.files_scanned, first.mapper.pings, first.mapper.data_envelopes], [11, 1, 3]);
  assert.deepEqual(first.mapper.exclusions, {
    delivery: { invalid_delivery: 7 }, timezone: { invalid_series: 1 }, timestamp: { invalid_series: 1 },
    sleep: { invalid_series: 1 }, steps: { invalid_record: 1 }, exercise: { excluded_writer: 1 },
    unmapped: { unsupported_type: 2 }, heart_rate: { unsupported_type: 1 },
    active_calories: { unsupported_type: 1 }, oxygen_saturation: { unsupported_type: 1 },
  });
  assert.equal(first.mapper.input_rows.exercise, 3);
  for (const [name, original] of originals) assert.deepEqual(readFileSync(join(raw, name)), original);
  assert.ok(app.check(sourceKey('exercise', 2)));
  assert.ok(app.check(sourceKey('exercise', 4)));
  assert.equal(app.check(sourceKey('exercise', 3)), undefined);
  assert.deepEqual(app.observations(), []);

  const badDigest = join(raw, 'f'.repeat(64));
  writeFileSync(badDigest, arriving, { mode: 0o600 });
  const before = history();
  const mismatch = failed(run({ failed: true }), 'scan');
  assert.equal(mismatch.reason, 'Watch spool digest mismatch');
  assert.equal(mismatch.mapper.files_scanned, 12);
  assert.equal(mismatch.logs[0]?.files_scanned, 12);
  unlinkSync(badDigest);
  symlinkSync(arrivingPath, badDigest);
  assert.equal(failed(run({ failed: true }), 'scan').logs[1]?.reason, 'Unexpected symbolic link');
  assert.deepEqual(history(), before);
  unlinkSync(badDigest);
  const changedMode = join(raw, originals.keys().next().value!);
  chmodSync(changedMode, 0o644);
  assert.equal(failed(run({ failed: true }), 'scan').logs[1]?.reason, 'Private storage permissions are invalid');
  chmodSync(changedMode, 0o600);
  const dropRead = app.preload('read-error', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    fs.open = async function(path, ...rest) {
      if (path === ${JSON.stringify(changedMode)}) throw Object.assign(new Error('fixture failed read'), { code: 'EIO' });
      return open(path, ...rest);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(failed(run({ failed: true, preload: dropRead }), 'scan').logs[1]?.reason, 'Input/output error');
  assert.deepEqual(history(), before);
  assert.equal(completed(run()).mapper.files_scanned, 12);
  assert.ok(app.check(sourceKey('exercise', 3)));
});

test('2. Sleep flags, stage partitions, omissions and returns preserve identity', t => {
  const app = fixture(t);
  const rows = [
    sleep(1, at(4, 0), 10800, [...nightStages].reverse()),
    sleep(1, at(4, 0), 10800, nightStages.slice(0, 1)),
    sleep(2, stamp(day, '15:00:00'), 3600,
      [stage(stamp(day, '14:00:00'), stamp(day, '15:00:00'), 3600, 'light')]),
    sleep(3, stamp(later, '10:00:00'), 10800),
    sleep(4, stamp(later, '12:00:00'), 10800, []),
    sleep(5, stamp(later, '14:00:00'), 10800,
      [stage(stamp(later, '11:00:00'), stamp(later, '14:00:00'), 10800, 'unknown')]),
    sleep(6, stamp(later, '16:00:00'), 10800,
      [stage(stamp(later, '13:00:00'), stamp(later, '15:59:00'), 10740, 'light')]),
    sleep(7, stamp(later, '18:00:00'), 10800,
      [stage(stamp(later, '15:00:00'), stamp(later, '16:30:00'), 5400, 'light'),
        stage(stamp(later, '16:20:00'), stamp(later, '18:00:00'), 6000, 'deep')]),
    sleep(15, stamp(later, '18:00:00'), 10800,
      [stage(stamp(later, '15:00:00'), stamp(later, '18:00:00'), 10799, 'light')]),
    sleep(16, stamp(later, '18:00:00.125'), 10800,
      [stage(stamp(later, '15:00:00'), stamp(later, '18:00:00.125'), 10800, 'light')]),
    sleep(17, stamp(later, '21:00:00'), 10800,
      [stage(stamp(later, '18:00:00'), stamp(later, '21:00:00'), 10800, 'light')]),
  ];
  app.publish(envelope(1, { sleep: rows }));
  const initial = completed(app.run());
  assert.deepEqual(initial.mapper.exclusions.sleep, { invalid_stages: 7, nap_stage: 1 });
  const night = sourceKey('sleep', 1);
  const nap = sourceKey('sleep', 2);
  const stages = app.children(night);
  assert.deepEqual(stages.map(row => [row.metric, row.value_num, row.basis]), [
    ['sleep_asleep_min', 160, 'computed'], ['sleep_awake_min', 20, 'computed'],
    ['sleep_deep_min', 40, 'computed'], ['sleep_light_min', 80, 'computed'], ['sleep_rem_min', 40, 'computed'],
  ]);
  assert.ok(stages.every(row => row.source_key === JSON.stringify(['sleep', writer, id(1), row.metric])));
  assert.deepEqual(app.children(nap), []);
  assert.equal(app.children(sourceKey('sleep', 17)).find(row => row.metric === 'sleep_deep_min')?.value_num, 0);
  for (const n of [3, 4, 5, 6, 7, 15, 16]) assert.deepEqual(app.children(sourceKey('sleep', n)), []);
  const query = app.hub(hub => hub.query({ from_day: day, to_day: day, series: [
    ...['count', 'start_local', 'end_local'].map(measure => ({
      event_kind: 'sleep', measure, where: { attributes: { nap: false } },
    })),
    { event_kind: 'sleep', measure: 'count', where: { attributes: { nap: true } } },
  ] }));
  assert.deepEqual(query.cells.map(cell => cell.mean), [1, '01:00', '04:00', 1]);

  const edited = stages.find(row => row.metric === 'sleep_rem_min');
  const deleted = stages.find(row => row.metric === 'sleep_deep_min');
  app.hub(hub => hub.amend({ changes: [
    { type: 'observation', id: edited?.id, set: { value: 41, unit: 'min' } },
    { type: 'observation', id: deleted?.id, delete: true },
  ] }));
  const partial = sleep(1, at(4, 0), 10800, nightStages.slice(0, 1), stamp(next, '14:00:00'));
  app.publish(envelope(2, { sleep: [partial] }));
  const removed = completed(app.run());
  assert.equal(removed.counts.find(row => row.record_type === 'observation' && row.day === day)?.removed, 3);
  assert.equal(removed.conflicts[0]?.reason, 'The source omitted a locally edited child observation');
  assert.deepEqual(app.children(night).map(row => [row.metric, row.value_num]), [['sleep_rem_min', 41]]);

  app.publish(envelope(3, {
    sleep: [sleep(1, at(4, 0), 10800, nightStages, stamp(next, '15:00:00'))],
    heart_rate_variability: [point(9, at(2, 0), { heart_rate_variability_millis: 30 })],
  }));
  const restored = completed(app.run());
  const change = restored.counts.find(row => row.record_type === 'observation' && row.day === day);
  assert.deepEqual([change?.skipped_deleted, change?.stored, change?.changed], [1, 1, 3]);
  assert.deepEqual(app.children(night).map(row => [row.metric, row.value_num]),
    [['sleep_asleep_min', 160], ['sleep_awake_min', 20], ['sleep_heart_rate_variability_rmssd', 30],
      ['sleep_light_min', 80], ['sleep_rem_min', 41]]);
  assert.equal(app.children(night, true).filter(row => row.deleted_at !== null).length, 1);
  for (const row of stages) {
    assert.equal(app.children(night, true).find(child => child.metric === row.metric)?.id, row.id);
  }
  const validNight = (revision: number) => sleep(2, stamp(day, '15:00:00'), 10800,
    [stage(stamp(day, '12:00:00'), stamp(day, '15:00:00'), 10800, 'light')], stamp(next, `${revision}:00:00`));
  const originalNapId = app.check(nap)?.id;
  app.publish(envelope(4, { sleep: [validNight(16)] }));
  completed(app.run());
  const convertedChildren = app.children(nap);
  assert.equal(convertedChildren.length, 5);
  assert.equal(app.check(nap)?.attributes, '{"nap":false}');
  app.publish(envelope(5, { sleep: [sleep(2, stamp(day, '15:00:00'), 3600, undefined, stamp(next, '17:00:00'))] }));
  completed(app.run());
  assert.equal(app.check(nap)?.attributes, '{"nap":true}');
  assert.deepEqual(app.children(nap), []);
  app.publish(envelope(6, { sleep: [validNight(18)] }));
  completed(app.run());
  assert.equal(app.check(nap)?.id, originalNapId);
  assert.equal(app.check(nap)?.attributes, '{"nap":false}');
  assert.deepEqual(app.children(nap).map(row => [row.id, row.value_num]), convertedChildren.map(row => [row.id, row.value_num]));
  const fresh = fixture(t);
  for (const name of readdirSync(app.raw)) fresh.publish(readFileSync(join(app.raw, name)));
  completed(fresh.run());
  assert.deepEqual(app.children(nap).map(row => [row.source_key, row.value_num, row.basis]),
    fresh.children(nap).map(row => [row.source_key, row.value_num, row.basis]));
});

test('3. Workout attributes, writer policy and deterministic revision evidence', t => {
  const app = fixture(t);
  const auto = exercise(1, 'automatic', { title: 'private fixture title',
    segments: [{ start_time: stamp(day, '06:00:01'), end_time: stamp(day, '06:00:02'), type: '64' }],
    laps: [], kcal: 1, meters: 3, notes: 'private fixture notes' });
  const active = exercise(2, 'active');
  const manual = exercise(3, 'manual');
  const noDevice = {
    ...exercise(4, 'automatic'), metadata: { ...exercise(4, 'automatic').metadata, device: undefined },
  };
  const revised = exercise(5, 'active', { name: 'older' });
  const newer = { ...revised, name: 'newer', metadata: { ...revised.metadata, last_modified: stamp(next, '14:00:00') } };
  const versioned = exercise(6, 'active', { name: 'version older' });
  const fuller = exercise(7, 'active');
  const less = { ...fuller, metadata: { ...fuller.metadata, start_zone_offset: undefined } };
  const unresolved = exercise(8, 'active', { name: 'choice A' });
  const unresolvedPeer = { ...unresolved, name: 'choice B' };
  const invalidPeer = exercise(9, 'active');
  const invalidTwin = { ...invalidPeer, duration_seconds: 10 };
  const candidates = [
    auto, active, manual, noDevice, revised, newer, fuller, less, invalidPeer, invalidTwin,
    exercise(10, undefined), exercise(11, 'unknown'), exercise(12, 'future_method'),
    exercise(13, 'active', { name: undefined }), exercise(14, 'manual', { source: other }),
    exercise(15, 'active', { uuid: 'broken' }), exercise(16, 'active', { source: '' }),
    exercise(17, 'active', { type: 'walk' }), exercise(18, 'active', { duration_seconds: 61 }),
  ];
  const copies = (rows: Row[]) => JSON.stringify(envelope(1, { exercise: rows }));
  const versions = (reverse: boolean) => {
    const a = JSON.stringify({ ...versioned, metadata: { ...versioned.metadata, client_record_version: 'VERSION_A' } })
      .replace('"VERSION_A"', '9007199254740992');
    const b = JSON.stringify({ ...versioned, name: 'version newer',
      metadata: { ...versioned.metadata, client_record_version: 'VERSION_B' } }).replace('"VERSION_B"', '9007199254740993');
    return copies([auto]).replace(JSON.stringify(auto), reverse ? `${b},${a},${JSON.stringify(auto)}` : `${a},${b},${JSON.stringify(auto)}`);
  };
  const tiedFile = (record: Row, prefix: string) => {
    for (let n = 0; n < 256; n++) {
      const body = JSON.stringify(envelope(1, { exercise: [record], timestamp: stamp(next, `13:30:00.${n}`) }));
      if (createHash('sha256').update(body).digest('hex').startsWith(prefix)) return app.publish(body);
    }
    throw new Error('Could not order the synthetic digest files');
  };
  const originals = [
    app.publish(copies(candidates)), app.publish(versions(false)), tiedFile(unresolved, '0'), tiedFile(unresolvedPeer, 'f'),
  ];
  const preview = completed(app.run({ dry: true }), 'preview-only');
  for (const file of originals) unlinkSync(join(app.raw, file));
  app.publish(copies([...candidates].reverse()));
  app.publish(versions(true));
  tiedFile(unresolvedPeer, '0');
  tiedFile(unresolved, 'f');
  const commit = completed(app.run());
  assert.deepEqual(commit.counts, preview.counts);
  assert.deepEqual(commit.mapper, preview.mapper);
  assert.equal(commit.mapper.duplicates.exercise, 1);
  assert.equal(commit.mapper.superseded.exercise, 3);
  assert.deepEqual(commit.mapper.exclusions.exercise, { ambiguous_revision: 1, invalid_record: 6, excluded_writer: 1 });
  for (const field of ['title', 'segments', 'laps', 'kcal', 'meters']) {
    assert.deepEqual(commit.mapper.exclusions[`exercise.${field}`], { optional_detail: 1 });
  }

  const records = app.select(`SELECT k.key, e.* FROM event e JOIN event_kind k ON k.id = e.kind_id ORDER BY e.source_key`);
  assert.ok(records.every(row => row.key === 'workout' && row.note === null));
  assert.deepEqual(records.map(row => row.basis),
    ['device', 'device', 'self_report', 'imported', 'device', 'device', 'device', 'imported', 'imported', 'imported']);
  assert.deepEqual(records.map(row => JSON.parse(String(row.attributes))), [
    { activity: 'walking', activity_code: '79', recording_method: 'automatic' },
    { activity: 'walking', activity_code: '79', recording_method: 'active' },
    { activity: 'walking', activity_code: '79', recording_method: 'manual' },
    { activity: 'walking', activity_code: '79', recording_method: 'automatic' },
    { activity: 'newer', activity_code: '79', recording_method: 'active' },
    { activity: 'version newer', activity_code: '79', recording_method: 'active' },
    { activity: 'walking', activity_code: '79', recording_method: 'active' },
    { activity: 'walking', activity_code: '79' },
    { activity: 'walking', activity_code: '79', recording_method: 'unknown' },
    { activity: 'walking', activity_code: '79', recording_method: 'future_method' },
  ]);
  assert.ok(records.every(row => Date.parse(String(row.end_utc)) - Date.parse(String(row.start_utc)) === 60_000));
  assert.deepEqual(app.children(sourceKey('exercise', 1)), []);
  const query = app.hub(hub => hub.query({ from_day: day, to_day: day, series: [
    { event_kind: 'workout', measure: 'count' },
    { event_kind: 'workout', measure: 'count', where: { attributes: { activity: 'walking' } } },
  ] }));
  assert.deepEqual(query.cells.map(cell => cell.mean), [10, 8]);
  assert.doesNotMatch(JSON.stringify(commit), /private fixture/);
  app.publish(envelope(2, { exercise: [{
    ...active, type: '01', name: 'fixture cycling', metadata: { ...active.metadata, recording_method: 'manual',
      last_modified: stamp(next, '16:00:00.000000001') },
  }] }));
  completed(app.run());
  assert.equal(app.check(sourceKey('exercise', 2))?.id, records[1]?.id);
  assert.deepEqual(JSON.parse(String(app.check(sourceKey('exercise', 2))?.attributes)),
    { activity: 'fixture cycling', activity_code: '01', recording_method: 'manual' });
});

test('4. Full wire precision selects revisions and preserves independent civil offsets', t => {
  const app = fixture(t, 'America/New_York');
  const base = exercise(1, 'active');
  const interval = {
    ...base, start_time: stamp(day, '06:00:00.000900'), end_time: stamp(day, '06:01:01.000100'),
    metadata: { ...base.metadata, start_zone_offset: '-05:00', end_zone_offset: '-04:00',
      last_modified: stamp(next, '13:00:00.123400001') },
  };
  const older = { ...interval, name: 'older',
    metadata: { ...interval.metadata, last_modified: stamp(next, '13:00:00.123400000') } };
  const firstFold = point(2, '2061-11-06T05:30:00.123456Z', { bpm: 55 }, { zone_offset: '-04:00' });
  const secondFold = point(6, '2061-11-06T06:30:00.123456Z', { kilograms: 55 }, { zone_offset: '-05:00' });
  const missingOffset = point(7, stamp(day, '04:00:00'), { bpm: 77 }, { zone_offset: undefined });
  const explicitZero = point(8, stamp(day, '04:00:00'), { bpm: 81 }, { zone_offset: 'Z' });
  const invalidOffset = point(3, stamp(day, '04:00:00'), { bpm: 88 }, { zone_offset: '+00:00:30' });
  const missingWireOffset = point(4, `${day}T04:30:00`, { bpm: 89 });
  const tooFine = point(5, stamp(day, '04:30:00.1234567890'), { bpm: 90 });
  const missingIntervalOffsets = [[undefined, '+00:00'], ['+00:00', undefined], [undefined, undefined]]
    .map(([start_zone_offset, end_zone_offset], index) => ({
      ...base, uuid: id(10 + index), metadata: { ...base.metadata, start_zone_offset, end_zone_offset },
    }));
  app.publish(envelope(8, {
    exercise: [older, interval, ...missingIntervalOffsets], weight: [secondFold],
    resting_heart_rate: [firstFold, invalidOffset, missingWireOffset, missingOffset, explicitZero, tooFine],
  },
    'America/New_York'));
  const result = completed(app.run());
  assert.equal(result.mapper.superseded.exercise, 1);
  assert.deepEqual(result.mapper.exclusions.resting_heart_rate, { invalid_record: 3, missing_offset: 1 });
  assert.deepEqual(result.mapper.exclusions.exercise, { missing_offset: 3 });
  const row = app.check(sourceKey('exercise', 1));
  assert.ok(row);
  assert.deepEqual([row.start_utc, row.end_utc, row.start_offset_min, row.end_offset_min, row.tz_assumed,
    row.time_precision, row.attributes],
  [stamp(day, '06:00:00.000'), stamp(day, '06:01:01.000'), -300, -240, 0, 'exact',
    '{"activity":"walking","activity_code":"79","recording_method":"active"}']);
  assert.deepEqual(app.observations().map(observation => [
    observation.start_utc, observation.start_offset_min, observation.tz_assumed,
  ]), [
    ['2061-11-06T06:30:00.123Z', -300, 0], [stamp(day, '04:00:00.000'), 0, 0], ['2061-11-06T05:30:00.123Z', -240, 0],
  ]);
  const tokyo = completed(app.run({ dry: true, tz: 'Asia/Tokyo' }), 'preview-only');
  const hawaii = completed(app.run({ dry: true, tz: 'Pacific/Honolulu' }), 'preview-only');
  assert.deepEqual(tokyo.counts, hawaii.counts);
  assert.deepEqual(tokyo.mapper, hawaii.mapper);
});

test('5. Daily winners replace whole snapshots by sequence and keep source date labels', t => {
  const app = fixture(t, 'Pacific/Honolulu');
  const zone = 'Asia/Tokyo';
  const old = [
    { date: day, steps: 50, total_calories: 90.5 },
    { date: next, steps: 22, total_calories: 40 },
  ];
  const detail = { uuid: id(1), source: other, metadata,
    start_time: stamp(day, '01:00:00'), end_time: stamp(day, '02:00:00') };
  app.publish(envelope(11, {
    daily_totals: old, steps: [{ ...detail, count: 999 }], total_calories: [{ ...detail, calories: 999.5 }],
  }, zone));
  completed(app.run());
  const newRow = { date: day, steps: 0, total_calories: 80.25 };
  const future = '2099-12-31';
  const disputed = '2061-02-07';
  app.publish(envelope(20, {
    daily_totals: [newRow, { ...newRow, ignored: true },
      { date: next, total_calories: -1 }, { date: later, steps: 2, total_calories: 4 },
      { date: disputed, steps: 4, total_calories: 11 }, { date: future, steps: 1, total_calories: 2 }],
    steps: [bucket(day, '01', '02', { sample_count: 3, complete: true, total: 999 })],
    total_calories: [bucket(day, '01', '02', { sample_count: 3, complete: true, total: 999.5 })],
    _resolutions: { steps: '1h', total_calories: '1h' },
  }, zone));
  const historical = '2061-02-03';
  app.publish(envelope(10, {
    timestamp: stamp(later, '13:31:00.123456'),
    daily_totals: [old[0], { date: historical, steps: 10, total_calories: 20 }],
    backfill: true, window_start: stamp(historical, '00:00:00'),
    window_end: stamp(next, '00:00:00'), window_complete: true,
  }, zone));
  app.publish(envelope(20, { daily_totals: [{ date: later, steps: 2, total_calories: 4 }, { date: '2061-02-30' }] }, 'UTC'));
  app.publish(envelope(21, { daily_totals: [{ date: disputed, steps: 5, total_calories: 12 }] }, 'Invalid/Zone'));
  const run = completed(app.run());
  assert.deepEqual(run.mapper.daily_snapshot_dates, {
    steps: [historical, day, future], total_energy_expenditure: [historical, day, future],
  });
  assert.equal(run.mapper.duplicates.daily_totals, 1);
  assert.equal(run.mapper.superseded.daily_totals, 4);
  assert.equal(run.mapper.sequence_reversals, 1);
  assert.deepEqual(run.mapper.exclusions, {
    daily_totals: { ambiguous_daily_value: 1, invalid_record: 1 },
    steps: { missing_field: 1, detail_only: 2 },
    total_calories: { detail_only: 2 },
    total_energy_expenditure: { invalid_record: 1 },
    timezone: { invalid_series: 1 }, 'daily_totals.timezone': { invalid_series: 1 },
  });
  const rows = app.observations();
  assert.deepEqual(rows.map(row => [row.metric, row.day, row.value_num, row.reported_unit]), [
    ['steps', historical, 10, 'count'], ['steps', day, 0, 'count'], ['steps', next, 22, 'count'], ['steps', future, 1, 'count'],
    ['total_energy_expenditure', historical, 20, 'kcal'], ['total_energy_expenditure', day, 80.25, 'kcal'],
    ['total_energy_expenditure', next, 40, 'kcal'], ['total_energy_expenditure', future, 2, 'kcal'],
  ]);
  assert.ok(rows.every(row => row.time_precision === 'day' && row.start_offset_min === 540 && row.basis === 'imported'));
  assert.equal(rows[1]?.source_key, JSON.stringify(['day', 'steps', day]));
  assert.equal(rows[1]?.start_utc, stamp(day, '03:00:00.000'));
});

test('5. Standalone daily points select the latest UTC per source date across writers', t => {
  const app = fixture(t);
  const time = stamp(day, '23:59:00');
  const waist = point(5, stamp(day, '02:40:00'), { kilograms: 61 }, { recording_method: 'manual' });
  const rateRows = [
    point(1, stamp(day, '22:00:00'), { bpm: 55 }),
    point(2, time, { bpm: 61 }, { recording_method: 'automatic' }, other),
    point(3, time, { bpm: 61 }, { recording_method: 'automatic' }),
    point(4, stamp(next, '01:00:00'), { bpm: 62 }),
    point(40, stamp(next, '22:00:01'), { bpm: 64 }, { zone_offset: '+01:00' }),
    point(41, stamp(next, '22:00:02'), { bpm: 64.5 }),
  ];
  const vo2Rows = [
    point(6, stamp(day, '17:00:00'), { vo2_ml_per_min_per_kg: 38 }),
    point(7, stamp(day, '20:00:00'), { vo2_ml_per_min_per_kg: 39.5 }, {}, other),
    point(8, stamp(next, '06:00:00'), { vo2_ml_per_min_per_kg: 42 }),
    point(9, stamp(next, '06:00:00'), { vo2_ml_per_min_per_kg: 43 }, {}, other),
    point(10, stamp(later, '08:00:00'), { vo2_ml_per_min_per_kg: 45 }),
    point(11, stamp(later, '08:00:00'), { vo2_ml_per_min_per_kg: 45 }, { zone_offset: '-04:00' }, other),
    point(12, stamp('2061-02-07', '08:00:00'), { vo2_ml_per_min_per_kg: 44 }),
    point(13, stamp('2061-02-07', '08:00:00'), { vo2_ml_per_min_per_kg: 44 },
      { recording_method: 'automatic' }, other),
  ];
  const weightRows = [
    point(14, stamp(day, '01:40:00'), { kilograms: 60 }, { zone_offset: '-05:00' }, other),
    waist,
  ];
  const body = (reverse = false) => envelope(1, {
    resting_heart_rate: reverse ? [...rateRows].reverse() : rateRows,
    weight: reverse ? [...weightRows].reverse() : weightRows,
    vo2_max: reverse ? [...vo2Rows].reverse() : vo2Rows,
  });
  const forward = app.publish(body());
  const preview = completed(app.run({ dry: true }), 'preview-only');
  unlinkSync(join(app.raw, forward));
  app.publish(body(true));
  const result = completed(app.run());
  assert.deepEqual(result.mapper, preview.mapper);
  assert.deepEqual(result.counts, preview.counts);
  assert.equal(result.mapper.duplicates.resting_heart_rate, 1);
  assert.equal(result.mapper.exclusions.resting_heart_rate?.invalid_record, 1);
  assert.equal(result.mapper.exclusions.vo2_max?.ambiguous_daily_value, 3);
  assert.deepEqual(result.mapper.superseded, { resting_heart_rate: 2, vo2_max: 1 });
  assert.deepEqual(app.observations().map(row => [row.metric, row.day, row.source_key, row.value_num,
    row.reported_unit, row.basis, row.start_utc]), [
    ['body_mass', '2061-02-03', JSON.stringify(['day', 'body_mass', '2061-02-03']), 60, 'kg', 'imported',
      stamp(day, '01:40:00.000')],
    ['body_mass', '2061-02-03', JSON.stringify(['day', 'body_mass', day]), 61, 'kg', 'self_report',
      stamp(day, '02:40:00.000')],
    ['resting_heart_rate', day, JSON.stringify(['day', 'resting_heart_rate', day]), 61, 'bpm', 'device',
      stamp(day, '23:59:00.000')],
    ['resting_heart_rate', next, JSON.stringify(['day', 'resting_heart_rate', next]), 64, 'bpm', 'imported',
      stamp(next, '22:00:01.000')],
    ['vo2_max', day, JSON.stringify(['day', 'vo2_max', day]), 39.5, 'mL/kg/min', 'imported', stamp(day, '20:00:00.000')],
  ]);

  const revision = point(5, stamp(next, '02:40:00'), { kilograms: 63 }, { last_modified: stamp(next, '15:00:00') });
  app.publish(envelope(2, { weight: [revision] }));
  completed(app.run());
  assert.deepEqual(app.observations().filter(row => row.metric === 'body_mass')
    .map(row => [row.source_key, row.day, row.value_num]), [
    [JSON.stringify(['day', 'body_mass', '2061-02-03']), '2061-02-03', 60],
    [JSON.stringify(['day', 'body_mass', day]), '2061-02-03', 61],
    [JSON.stringify(['day', 'body_mass', next]), day, 63],
  ]);
});

test('6. Night means and standalone vitals reconcile each accepted contribution', t => {
  const app = fixture(t);
  const night = sleep(1, stamp(next, '06:30:00'), 26100);
  const empty = sleep(2, stamp(later, '06:30:00'), 26100);
  const start = stamp(day, '23:15:00');
  const wake = stamp(next, '06:30:00');
  const napTime = stamp(day, '15:30:00');
  app.publish(envelope(1, {
    heart_rate_variability: [
      point(3, start, { heart_rate_variability_millis: 10 }, { zone_offset: '+01:00' }),
      point(4, wake, { heart_rate_variability_millis: 99 }),
      point(7, napTime, { heart_rate_variability_millis: 12 }),
    ],
    respiratory_rate: [point(5, start, { rate: 10 }), point(6, wake, { rate: 99 }), point(8, napTime, { rate: 12 })],
  }));
  completed(app.run());
  const original = app.observations().find(row => row.source_key === sourceKey('heart_rate_variability', 3));
  const originalRate = app.observations().find(row => row.source_key === sourceKey('respiratory_rate', 5));
  assert.equal(original?.value_num, 10);

  app.publish(envelope(2, { sleep: [
    night, empty, sleep(10, stamp(day, '16:00:00'), 3600),
    { ...sleep(11, stamp(next, '10:00:00'), 12600), source: other },
  ] }));
  const primary = bucket(next, '06', '07', {
    sample_count: 3, min: 19, avg: 20, max: 21, metadata: { start_zone_offset: '+02:00' },
  });
  const outside = { ...primary, bucket_start: stamp(day, '23:00:00'), bucket_end: stamp(next, '00:00:00'), complete: false };
  const hourly = (sequence: number, rows: Row[], annotation: Row = {}) => envelope(sequence, {
    _resolutions: { heart_rate_variability: '1h', respiratory_rate: '1h' },
    heart_rate_variability: rows, respiratory_rate: rows, ...annotation,
  });
  app.publish(hourly(3, [primary, outside]));
  const first = completed(app.run());
  assert.equal(first.mapper.exclusions.sleep?.excluded_writer, 1);
  const values = (n = 1) => app.children(sourceKey('sleep', n)).map(row => [row.metric, row.value_num, row.basis]);
  assert.deepEqual(values(), [['sleep_heart_rate_variability_rmssd', 17.5, 'computed'], ['sleep_respiratory_rate', 17.5, 'computed']]);
  assert.ok(first.counts.some(row => row.record_type === 'observation' && row.day === day && row.stored === 4 && row.removed === 2));
  assert.deepEqual(values(2), []);
  assert.deepEqual(values(10), []);
  const live = () => app.observations().filter(row => row.deleted_at === null);
  for (const [type, unit, wakeId, napId] of [
    ['heart_rate_variability', 'ms', 4, 7], ['respiratory_rate', 'breaths/min', 6, 8],
  ] as const) {
    const packetKey = JSON.stringify(['packet', type, '3', stamp(day, '23:00:00'), stamp(next, '00:00:00')]);
    const packet = live().find(row => row.source_key === packetKey);
    assert.deepEqual([packet?.value_num, packet?.start_utc, packet?.start_offset_min, packet?.reported_unit, packet?.basis],
      [20, stamp(day, '23:00:00.000'), 120, unit, 'imported']);
    const awakening = live().find(row => row.source_key === sourceKey(type, wakeId));
    assert.deepEqual([awakening?.value_num, awakening?.start_utc], [99, stamp(next, '06:30:00.000')]);
    assert.equal(live().find(row => row.source_key === sourceKey(type, napId))?.value_num, 12);
  }
  assert.equal(live().some(row => row.id === original?.id), false);
  const amendedHour = { ...primary, sample_count: 1, min: 30, avg: 30, max: 30 };
  app.publish(hourly(4, [amendedHour]));
  completed(app.run());
  const expected = [['sleep_heart_rate_variability_rmssd', 20, 'computed'], ['sleep_respiratory_rate', 20, 'computed']];
  assert.deepEqual(values(), expected);
  app.publish(hourly(3, [primary], { timestamp: stamp(next, '13:30:00.123457') }));
  app.publish(hourly(4, [amendedHour], { timestamp: stamp(next, '13:30:00.123458') }));
  assert.deepEqual(completed(app.run(), 'preview-only').mapper.duplicates, { heart_rate_variability: 2, respiratory_rate: 2 });

  const short = sleep(1, stamp(next, '06:30:00'), 25200, undefined, stamp(next, '17:00:00'));
  app.publish(envelope(5, {
    sleep: [short, { ...short, uuid: id(12) }],
    respiratory_rate: [point(5, start, { rate: 11 }, { last_modified: stamp(next, '17:00:00') })],
  }));
  const shortened = completed(app.run());
  assert.equal(shortened.mapper.overlapping_nights, 1);
  assert.deepEqual(values(), [['sleep_heart_rate_variability_rmssd', 22.5, 'computed'], ['sleep_respiratory_rate', 22.5, 'computed']]);
  assert.deepEqual(values(12), values());
  assert.equal(live().find(row => row.source_key === original?.source_key)?.id, original?.id);
  assert.equal(live().find(row => row.id === original?.id)?.value_num, 10);
  const restoredRate = live().find(row => row.source_key === originalRate?.source_key);
  assert.deepEqual([restoredRate?.id, restoredRate?.value_num, restoredRate?.deletion_id], [originalRate?.id, 11, null]);

  const expanded = { ...night, metadata: { ...night.metadata, last_modified: stamp(next, '18:00:00') } };
  app.publish(envelope(6, { sleep: [expanded] }));
  const override = app.preload('refused-night', `
    import adapter from ${JSON.stringify(pathToFileURL(watchPath).href)};
    export default { ...adapter, async plan(report) {
      const result = await adapter.plan(report);
      const night = result.items.find(item => item.source_key === ${JSON.stringify(sourceKey('sleep', 1))});
      night.data.kind = 'workout';
      night.data.observations = [];
      return result;
    } };
  `);
  assert.equal(completed(app.run({ adapter: override }), 'preview-only').refused.length, 1);
  assert.deepEqual(values(), [['sleep_heart_rate_variability_rmssd', 22.5, 'computed'], ['sleep_respiratory_rate', 22.5, 'computed']]);
  assert.equal(live().find(row => row.id === original?.id)?.value_num, 10);
  const meanId = app.children(sourceKey('sleep', 1)).find(row => row.metric === 'sleep_heart_rate_variability_rmssd')?.id;
  app.hub(hub => hub.amend({ changes: [{ type: 'observation', id: meanId, delete: true }] }));
  const skipped = completed(app.run());
  assert.ok(skipped.counts.some(row => row.record_type === 'observation' && row.skipped_deleted === 1));
  assert.equal(live().find(row => row.id === original?.id)?.value_num, 10);

  app.hub(hub => hub.amend({ changes: [{ type: 'observation', id: original?.id, set: { value: 11, unit: 'ms' } }] }));
  app.publish(envelope(7, { sleep: [{ ...expanded, uuid: id(13) }] }));
  const conflict = completed(app.run());
  assert.ok(conflict.conflicts.some(note => note.reason === 'The source omitted a locally edited standalone observation'));
  assert.equal(live().find(row => row.id === original?.id)?.value_num, 11);
});

test('7. Preview and commit use the same watch plan and retain core dispositions', t => {
  const app = fixture(t, 'Etc/UTC', true);
  const night = sleep(1, at(4, 0), 10800);
  const original = exercise(2, 'active');
  app.publish(envelope(1, { sleep: [night], exercise: [original] }));
  const receipts = app.hh(['doctor']).stdout;
  assert.match(receipts, /Watch spool: 1 final file/);
  const initial = completed(app.run());
  assert.equal(initial.counts.find(row => row.record_type === 'event')?.stored, 2);
  assert.deepEqual(app.select('SELECT key FROM event_kind ORDER BY key').map(row => row.key), ['meal', 'sleep', 'workout']);
  assert.deepEqual(app.select('SELECT key, category, unit, daily_reducer FROM metric ORDER BY key')
    .map(row => [row.key, row.category, row.unit, row.daily_reducer]), [
    ['body_mass', 'body', 'kg', 'last'],
    ['heart_rate_variability_rmssd', 'vital', 'ms', 'last'],
    ['respiratory_rate', 'vital', 'breaths/min', 'last'],
    ['resting_heart_rate', 'vital', 'bpm', 'mean'],
    ['sleep_asleep_min', 'sleep', 'min', 'sum'],
    ['sleep_awake_min', 'sleep', 'min', 'sum'],
    ['sleep_deep_min', 'sleep', 'min', 'sum'],
    ['sleep_heart_rate_variability_rmssd', 'sleep', 'ms', 'last'],
    ['sleep_light_min', 'sleep', 'min', 'sum'],
    ['sleep_rem_min', 'sleep', 'min', 'sum'],
    ['sleep_respiratory_rate', 'sleep', 'breaths/min', 'last'],
    ['steps', 'activity', 'count', 'sum'],
    ['total_energy_expenditure', 'activity', 'kcal', 'sum'],
    ['vo2_max', 'vital', 'mL/kg/min', 'last'],
  ]);
  const overview = () => app.hub(hub => hub.overview({})).last_imports[0] as Row | undefined;
  const baseline = app.history();
  const clean = overview();
  assert.equal(clean?.source, 'health_connect');
  assert.equal(clean?.failed, false);
  assert.equal(app.hh(['doctor']).stdout, receipts);
  completed(app.run(), 'preview-only');
  completed(app.run({ dry: true }), 'preview-only');
  assert.deepEqual(app.history(), baseline);

  const override = app.preload('kind-conflict', `
    import adapter from ${JSON.stringify(pathToFileURL(watchPath).href)};
    export default { ...adapter, async plan(report) {
      const result = await adapter.plan(report);
      result.items.find(item => item.source_key === ${JSON.stringify(sourceKey('exercise', 2))}).data.kind = 'sleep';
      return result;
    } };
  `);
  const refusal = completed(app.run({ adapter: override }), 'preview-only');
  assert.equal(refusal.refused.length, 1);
  assert.match(refusal.refused[0]!.reason, /belongs to a different kind/);
  assert.equal(refusal.refused[0]?.source_key, sourceKey('exercise', 2));
  assert.doesNotMatch(JSON.stringify(refusal.logs), new RegExp(id(2)));
  assert.match(JSON.stringify(refusal.logs), /belongs to a different kind/);
  assert.deepEqual(app.history(), baseline);

  const watchNightId = app.check(sourceKey('sleep', 1))?.id;
  app.hub(hub => hub.amend({ changes: [{ type: 'event', id: watchNightId, set: { note: 'fixture private note' } }] }));
  app.publish(envelope(2, { sleep: [sleep(1, at(3, 55), 10800, undefined, stamp(next, '15:00:00'))] }));
  const conflict = completed(app.run(), 'preview-only');
  assert.equal(conflict.conflicts[0]?.reason, 'The event was edited locally');
  assert.doesNotMatch(JSON.stringify(conflict.logs), /fixture private note/);
  assert.deepEqual(app.history(), baseline);
  assert.deepEqual(overview(), clean);

  app.hub(hub => hub.record({ events: [{ kind: 'sleep', start: at(1, 0), end: at(4, 0),
    attributes: { nap: false }, basis: 'imported' }] }));
  app.publish(envelope(3, {
    sleep: [{ ...night, uuid: id(3) }],
    heart_rate_variability: [point(10, at(2, 0), { heart_rate_variability_millis: 25 })],
    deleted_records: [{ type: 'sleep', uuid: id(1) }, { type: 'steps', uuid: id(5) }, { type: 'total_calories', uuid: id(6) }],
  }));
  const added = completed(app.run());
  assert.equal(added.mapper.overlapping_nights, 1);
  assert.equal(added.mapper.exclusions.deleted_records?.source_deletion, 3);
  assert.equal(app.children(sourceKey('sleep', 1))[0]?.value_num, 25);
  assert.equal(app.select('SELECT COUNT(*) AS n FROM event WHERE deleted_at IS NULL')[0]?.n, 4);
  assert.equal(overview()?.conflicts, 1);
  const childId = app.children(sourceKey('sleep', 1))[0]?.id;
  app.hub(hub => hub.amend({ changes: [{ type: 'event', id: app.check(sourceKey('sleep', 3))?.id,
    set: { note: 'another fixture edit' } }] }));

  app.publish(envelope(4, {
    heart_rate_variability: [point(10, at(2, 0), { heart_rate_variability_millis: 29 },
      { last_modified: stamp(next, '16:00:00') })],
  }));
  const childOnly = completed(app.run());
  assert.equal(childOnly.counts.find(row => row.record_type === 'event' && row.day === day)?.changed, 0);
  assert.equal(childOnly.counts.find(row => row.record_type === 'observation' && row.day === day)?.changed, 2);
  assert.equal(app.children(sourceKey('sleep', 1))[0]?.value_num, 29);

  const originalId = app.check(sourceKey('exercise', 2))?.id;
  app.publish(envelope(5, { exercise: [{ ...original, name: 'new activity',
    metadata: { ...original.metadata, last_modified: stamp(next, '18:00:00') } }] }));
  const hook = app.preload('edit-between-preview-and-commit', `
    import { ServiceDatabase } from ${JSON.stringify(pathToFileURL(resolve('src/db.ts')).href)};
    import { HealthHub } from ${JSON.stringify(pathToFileURL(resolve('src/core.ts')).href)};
    const backup = ServiceDatabase.prototype.preImportBackup;
    ServiceDatabase.prototype.preImportBackup = function() {
      new HealthHub(this).amend({ changes: [{ type: 'event', id: ${originalId}, set: { note: 'concurrent fixture' } }] });
      return backup.call(this);
    };
  `);
  const concurrent = completed(app.run({ preload: hook }));
  assert.equal(concurrent.counts.find(row => row.record_type === 'event' && row.day === day)?.changed, 0);
  assert.ok(concurrent.conflicts.some(note => note.source_key === sourceKey('exercise', 2)));
  assert.equal(app.check(sourceKey('exercise', 2))?.note, 'concurrent fixture');

  app.hub(hub => hub.amend({ changes: [{ type: 'event', id: watchNightId, delete: true }] }));
  const deleted = completed(app.run(), 'preview-only');
  assert.ok(deleted.counts.some(row => row.record_type === 'event' && row.skipped_deleted === 1));
  assert.ok(deleted.counts.some(row => row.record_type === 'observation' && row.skipped_deleted === 1));
  assert.equal(app.children(sourceKey('sleep', 1), true)[0]?.id, childId);
  assert.notEqual(app.children(sourceKey('sleep', 1), true)[0]?.deleted_at, null);
});

test('7. Retention keeps the 20 newest verified pre-import snapshots independently', t => {
  const app = fixture(t);
  const backups = join(app.home, 'backups');
  const makeBackup = (kind: string) => {
    const result = app.hh(['backup', '--kind', kind]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const migrate = makeBackup('pre-migrate');
  const expired = join(backups, 'pre-migrate-2020-01-01T00:00:00.000Z.db');
  const current = join(backups, 'pre-migrate-2020-01-02T00:00:00.000Z.db');
  copyFileSync(migrate, expired);
  renameSync(migrate, current);
  const recent = makeBackup('pre-migrate');
  const daily = makeBackup('daily');
  const monthFirst = join(backups, 'daily-2020-01-01T00:00:00.000Z.db');
  copyFileSync(daily, monthFirst);
  for (let n = 2; n <= 16; n++) copyFileSync(daily, join(backups, `daily-2020-01-${two(n)}T00:00:00.000Z.db`));

  let first = '';
  for (let n = 1; n <= 21; n++) {
    app.publish(envelope(n, { daily_totals: [{ date: day, steps: n }] }));
    completed(app.run());
    if (n === 1) first = readdirSync(backups).find(name => name.startsWith('pre-import-'))!;
  }
  const files = readdirSync(backups).sort();
  const imports = files.filter(name => name.startsWith('pre-import-'));
  assert.equal(imports.length, 20);
  assert.ok(!imports.includes(first));
  assert.deepEqual(files.filter(name => name.startsWith('pre-migrate-')), [recent.split('/').at(-1)]);
  assert.equal(files.filter(name => name.startsWith('daily-')).length, 15);
  assert.ok(files.includes(monthFirst.split('/').at(-1)!));
  for (const file of [imports[0]!, imports.at(-1)!]) {
    const result = app.hh(['verify', join(backups, file)]);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('8. Failed real ingest publishes partial archive counts and retry converges', t => {
  const app = fixture(t);
  const body = envelope(1, { exercise: Array.from({ length: 1001 }, (_, index) => exercise(index + 1, 'active')) });
  app.publish(body);
  const receipts = app.hh(['doctor']).stdout;
  const digest = join(app.raw, 'f'.repeat(64));
  writeFileSync(digest, 'wrong digest', { mode: 0o600 });
  const beforeIngest = failed(app.run({ failed: true }), 'scan');
  assert.ok(beforeIngest.logs.some(line => line.operation === 'watch_mapper'));
  assert.deepEqual(app.history(), { runs: [], snapshots: 0 });
  unlinkSync(digest);

  const hook = app.preload('throw-commit', `
    import { ServiceDatabase } from ${JSON.stringify(pathToFileURL(resolve('src/db.ts')).href)};
    const live = new WeakSet();
    const backup = ServiceDatabase.prototype.preImportBackup;
    const add = ServiceDatabase.prototype.add;
    let events = 0;
    ServiceDatabase.prototype.preImportBackup = function() { backup.call(this); live.add(this); };
    ServiceDatabase.prototype.add = function(table, ...args) {
      if (live.has(this) && table === 'event' && ++events === 1001) throw new Error('fixture private commit failure');
      return add.call(this, table, ...args);
    };
  `);
  const failure = failed(app.run({ failed: true, preload: hook }), 'commit');
  assert.equal(failure.reason, 'fixture private commit failure');
  assert.doesNotMatch(JSON.stringify(failure.logs), /fixture private commit failure/);
  assert.equal(app.hub(hub => hub.overview({})).last_imports[0]?.failed, true);
  assert.equal(app.history().runs.at(-1)?.error, 'fixture private commit failure');
  assert.equal(app.history().snapshots, 1);
  assert.equal(app.select('SELECT SUM(stored) AS n FROM import_run_day')[0]?.n, 1000);
  assert.equal(app.select('SELECT COUNT(*) AS n FROM event')[0]?.n, 1000);
  assert.equal(app.hh(['doctor']).stdout, receipts);

  const retry = completed(app.run());
  assert.deepEqual(retry.counts.map(row => [row.stored, row.unchanged]), [[1, 1000]]);
  assert.equal(app.hub(hub => hub.overview({})).last_imports[0]?.failed, false);
  const uninterrupted = fixture(t);
  uninterrupted.publish(body);
  completed(uninterrupted.run());
  const statement = 'SELECT source_key, kind_id, start_utc, end_utc, basis, attributes FROM event ORDER BY source_key';
  assert.deepEqual(app.select(statement), uninterrupted.select(statement));
});

test('a measured packet starting off a whole UTC hour is excluded', t => {
  const app = fixture(t);
  app.publish(envelope(1, {
    _resolutions: { respiratory_rate: '1h' },
    respiratory_rate: [{
      bucket_start: at(3, 15), bucket_end: at(4, 15), sources: [writer],
      sample_count: 2, min: 5, avg: 6, max: 7, metadata: { start_zone_offset: '+00:00' },
    }],
  }));
  const result = completed(app.run(), 'preview-only');
  assert.equal(result.mapper.exclusions.respiratory_rate?.invalid_record, 1);
  assert.deepEqual(result.counts, []);
  assert.deepEqual(app.observations(), []);
});

test('Unsupported resolutions, malformed notices and ineligible packets are counted', t => {
  const app = fixture(t);
  const row = bucket(next, '03', '04', {
    sample_count: 2, min: 5, avg: 6, max: 7, metadata: { start_zone_offset: '+00:00' },
  });
  app.publish(envelope(1, {
    sleep: [sleep(1, at(4, 0), 10800)], deleted_records: [{ type: 'steps', uuid: 'broken' }],
    _resolutions: { steps: '15m', respiratory_rate: '1h' },
    steps: [bucket(day, '01', '02', { sample_count: 3, complete: true, total: 999 })],
    respiratory_rate: [row, { ...row, avg: 7 }],
  }));
  app.publish(envelope(2, {
    _resolutions: { respiratory_rate: '1h' },
    respiratory_rate: [
      { ...row, complete: true }, { ...row, complete: 1 }, { ...row, metadata: undefined },
      { ...row, sample_count: 0 }, { ...row, avg: 10 }, { ...row, sources: [false] },
      { ...row, min: 100 }, { ...row, max: 0 }, { ...row, bucket_end: stamp(next, '05:00:00') },
    ],
  }));
  app.publish(envelope(3, { _resolutions: [] }));
  const result = completed(app.run());
  assert.deepEqual(result.mapper.exclusions, {
    sleep: { invalid_stages: 1 }, deleted_records: { invalid_record: 1 }, steps: { unsupported_resolution: 1 },
    respiratory_rate: { ambiguous_packet: 1, invalid_record: 6, unsupported_type: 2, missing_offset: 1 },
    _resolutions: { invalid_series: 1 },
  });
  assert.deepEqual(app.children(sourceKey('sleep', 1)), []);
});
