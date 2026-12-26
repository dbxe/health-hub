import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { HealthHub } from '../src/core.ts';
import { openServiceDatabase } from '../src/db.ts';

const d0 = '2001-03-01';
const d1 = '2001-03-02';
const d2 = '2001-03-03';
const d3 = '2001-03-04';
const d4 = '2001-03-05';
const d5 = '2001-03-06';
const dateRange = (from_day: string, to_day = from_day) => ({ from_day, to_day });
const object = z.record(z.string(), z.unknown());
type ObjectRow = z.infer<typeof object>;

function list(parent: ObjectRow, key: string) {
  return z.array(object).parse(parent[key]);
}

function first(parent: ObjectRow, key: string) {
  const row = list(parent, key)[0];
  assert.ok(row, `Missing ${key}`);
  return row;
}

function findCell(result: ObjectRow, spec: ObjectRow = {}) {
  const row = list(result, 'cells').find(value => Object.entries(spec).every(([key, input]) => value[key] === input));
  assert.ok(row, `No cell for ${JSON.stringify(spec)}`);
  return row;
}

function connect(home: string) {
  const previous = process.env.HEALTH_HUB_HOME;
  process.env.HEALTH_HUB_HOME = home;
  try {
    return openServiceDatabase();
  } finally {
    if (previous === undefined) delete process.env.HEALTH_HUB_HOME;
    else process.env.HEALTH_HUB_HOME = previous;
  }
}

async function setup(t: TestContext, dayStart = 4) {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-query-'));
  const home = join(root, 'data');
  const env = { HEALTH_HUB_HOME: home, TZ: 'Asia/Tokyo' };
  const initialized = spawnSync(process.execPath, ['src/hh.ts', 'init', '--time-zone', 'Etc/UTC', '--day-start-hour', String(dayStart)],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);
  const clock = `data:text/javascript,${encodeURIComponent(`
    const NativeDate = Date;
    const now = Date.parse("2001-03-04T03:00:00Z");
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
  `)}`;
  const client = new Client({ name: 'synthetic-query-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', clock, 'src/server.ts'], env,
  }));
  return { home, client };
}

async function call(client: Client, name: string, args: ObjectRow) {
  const reply = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(reply.isError), false, JSON.stringify(reply.content));
  return object.parse(reply.structuredContent);
}

function query(client: Client, args: ObjectRow) {
  return call(client, 'query', args);
}

function sleep(start: string, end: string, score: number, deep: number) {
  return { kind: 'sleep', start, end, basis: 'device', observations: [
    { metric: 'sleep_score', value: score }, { metric: 'sleep_deep_min', value: deep, unit: 'min' },
  ] };
}

function sauna(start: string) {
  return { kind: 'sauna', start, basis: 'self_report' };
}

function measure(metric: string, value: number, at: string, extras: ObjectRow = {}) {
  return { metric, value, at, basis: 'device', ...extras };
}

test('Exchange C answers late sauna and sleep in one call, with first-match and no-record groups', async t => {
  const { client } = await setup(t);
  await call(client, 'record', { events: [
    sleep(`${d1}T23:30Z`, `${d2}T07:30Z`, 80, 60),
    { kind: 'sleep', start: `${d1}T13:30Z`, end: `${d1}T14:00Z`, basis: 'self_report' },
    sleep(`${d2}T23:00Z`, `${d3}T06:00Z`, 70, 30),
    sleep(`${d3}T23:00Z`, `${d4}T05:00Z`, 60, 30),
    sleep(`${d4}T22:00Z`, `${d5}T07:00Z`, 90, 45),
    sauna(`${d1}T17:00Z`), sauna(`${d2}T00:30Z`), sauna(`${d2}T18:59Z`),
    { ...sauna(d4), time_precision: 'day' }, sauna(`${d5}T19:00Z`),
  ] });

  const answer = await query(client, { ...dateRange(d1, d5),
    series: [{ event_kind: 'sleep', measure: 'duration_min' }, { metric: 'sleep_score' }, { metric: 'deep sleep' }],
    split: [
      { when: [{ event_kind: 'sauna', where: { start_local_after: '19:00' } }] },
      { when: [{ event_kind: 'sauna', where: { start_local_before: '19:00' } }] },
    ],
  });
  const conventions = object.parse(answer.conventions);
  const groups = list(conventions, 'groups');
  assert.deepEqual(groups.map(row => row.name),
    ['sauna recorded, start ≥ 19:00', 'sauna recorded, start < 19:00', 'no qualifying record']);
  assert.deepEqual(first(groups[0]!, 'when').where,
    { attributes: {}, start_local_after: '19:00', start_local_after_inclusive: true });
  assert.deepEqual(first(groups[1]!, 'when').where,
    { attributes: {}, start_local_before: '19:00', start_local_before_inclusive: false });
  assert.equal(conventions.day, 'logical day = local date at start; days begin 04:00; an event belongs to the day it started');
  assert.equal(conventions.first_match_wins, true);
  assert.equal(conventions.range_inclusive, true);
  assert.deepEqual(list(answer, 'cells').map(row => [row.group, row.series, row.n_days, row.mean, row.unit]), [
    [0, 0, 1, 510, 'min'], [0, 1, 1, 80, 'score'], [0, 2, 1, 60, 'min'],
    [1, 0, 1, 420, 'min'], [1, 1, 1, 70, 'score'], [1, 2, 1, 30, 'min'],
    [2, 0, 2, 450, 'min'], [2, 1, 2, 75, 'score'], [2, 2, 2, 37.5, 'min'],
  ]);
  const duration = findCell(answer, { group: 0, series: 0 });
  assert.deepEqual([duration.basis_mix, duration.sources], [{ device: 0.5, self_report: 0.5 }, ['assistant']]);
  const outcomes = list(conventions, 'outcomes');
  assert.deepEqual(outcomes.slice(0, 3).map(row => [row.n_days, row.missing_days]),
    Array.from({ length: 3 }, () => [1, { count: 1, items: [d5], truncated: false }]));
  const noSaunaRecord = findCell(answer, { group: 2, series: 0 });
  assert.deepEqual([noSaunaRecord.min, noSaunaRecord.max, noSaunaRecord.median], [360, 540, 450]);
  assert.ok(Math.abs(z.number().parse(noSaunaRecord.sd) - 90) < 1e-10);
});

test('offset splits examine prior days, apply AND and first match, and exclude qualified condition days', async t => {
  const { client } = await setup(t);
  const lab = (value: number, date: string, time = '12:00', qualified = false) =>
    measure('LDL-C', value, `${date}T${time}Z`, { unit: 'mg/dL', basis: 'lab', ...(qualified ? { qualifier: '<' } : {}) });
  await call(client, 'record', {
    observations: [
      lab(10, d0, '12:00', true), lab(20, d1, '09:00', true), lab(10, d1), lab(30, d2), lab(2, d3),
      ...[10, 11, 22, 33, 0].map((value, i) => measure('steps', value, `2001-03-0${i + 1}T14:00Z`)),
    ],
    events: [sauna(`${d0}T20:00Z`), sauna(`${d1}T20:00Z`)],
  });
  const report = await query(client, { ...dateRange(d1, d4), series: [{ metric: 'steps' }], split: [
    { offset_days: 1, when: [{ event_kind: 'sauna' }] },
    { offset_days: 1, when: [{ metric: 'LDL-C', op: '>=', value: 10, unit: 'mg/dL' },
      { metric: 'steps', op: '>=', value: 20 }] },
  ] });
  assert.deepEqual(list(report, 'cells').map(row => [row.group, row.n_days, row.mean, row.unit]),
    [[0, 1, 22, 'count'], [1, 1, 33, 'count'], [2, 1, 0, 'count']]);
  const conventions = object.parse(report.conventions);
  assert.equal(first(conventions, 'periods').qualified_excluded_days, 1);
  const [, second] = list(conventions, 'groups');
  assert.ok(second);
  assert.equal(second.offset_days, 1);
  assert.deepEqual(first(second, 'when'), { metric: 'ldl_cholesterol', op: '>=', value: 10, unit: 'mg/dL', inclusive: true });
  assert.deepEqual(list(conventions, 'outcomes').map(row => row.missing_days),
    Array.from({ length: 3 }, () => ({ count: 0, items: [], truncated: false })));

  const numeric = await query(client, { ...dateRange(d0, d2), series: [{ metric: 'LDL-C', reducer: 'mean' }] });
  const cell = first(numeric, 'cells');
  assert.deepEqual([cell.n_days, cell.mean, cell.qualified_n, cell.unit, cell.basis_mix], [3, 55 / 3, 2, 'mg/dL', { lab: 1 }]);
});

test('Spearman uses tied ranks and signed lag on known paired days', async t => {
  const { client } = await setup(t);
  const days = [d1, d2, d3, d4, d5];
  await call(client, 'record', { observations: days.flatMap((date, index) => [
    measure('steps', [0.3, 0.1, 0.5, 0.6, 0.7][index]!, `${date}T16:00Z`),
    ...(index === 1 ? [measure('steps', 0.2, `${date}T17:00Z`)] : []),
    measure('sleep_score', [100, 1, 3, 2, 4][index]!, `${date}T16:00Z`),
  ]) });
  const args = { ...dateRange(d1, d5), series: [{ metric: 'steps' }, { metric: 'sleep_score' }] };
  for (const correlate of [{ a: 0, b: 1, lag_days: 1 }, { a: 1, b: 0, lag_days: -1 }]) {
    const result = await query(client, { ...args, correlate });
    const correlation = first(result, 'correlations');
    assert.deepEqual([correlation.period, correlation.bucket, correlation.group, correlation.n], ['current', 'all', 0, 4]);
    assert.ok(Math.abs(z.number().parse(correlation.rho) - 3 / Math.sqrt(22.5)) < 1e-12);
    assert.deepEqual(object.parse(result.conventions).correlate, correlate);
  }
  const empty = await query(client, { ...args, correlate: { a: 0, b: 1, lag_days: 10 } });
  assert.deepEqual([first(empty, 'correlations').rho, first(empty, 'correlations').n], [null, 0]);
});

test('clock statistics cross midnight, honor both offsets and ignore nominal day-precision times', async t => {
  const { client } = await setup(t);
  await call(client, 'record', { events: [
    { kind: 'sleep', start: `${d1}T23:30+02:00`, end: `${d2}T07:30+01:00`, basis: 'device', attributes: { nap: false } },
    { kind: 'sleep', start: `${d1}T23:40+02:00`, end: `${d2}T01:00+02:00`, basis: 'estimate', attributes: { nap: true } },
    { kind: 'sleep', start: `${d3}T00:30-04:00`, end: `${d3}T08:30-03:00`, basis: 'device', attributes: { nap: false } },
    { kind: 'sleep', start: d2, time_precision: 'day', basis: 'imported' },
  ] });
  const result = await query(client, { ...dateRange(d1, d2), series: [
    { event_kind: 'sleep', measure: 'start_local' }, { event_kind: 'sleep', measure: 'end_local' },
    { event_kind: 'sleep', measure: 'duration_min', where: { attributes: { nap: false } } },
    { event_kind: 'sleep', measure: 'count', where: { start_local_before: '14:00' } },
    { event_kind: 'sleep', measure: 'count' },
    { event_kind: 'sleep', measure: 'duration_min', where: { min_duration_min: 540 } },
  ] });
  const start = findCell(result, { series: 0 });
  assert.deepEqual([start.n_days, start.mean, start.median, start.min, start.max, start.unit, start.sd_unit],
    [2, '00:00', '00:00', '23:30', '00:30', 'HH:MM', 'min']);
  assert.ok(Math.abs(z.number().parse(start.sd) - 30) < 1e-9);
  assert.deepEqual([findCell(result, { series: 1 }).mean, findCell(result, { series: 1 }).max], ['08:00', '08:30']);
  assert.deepEqual(list(result, 'cells').slice(2).map(row => [row.series, row.n_days, row.mean, row.unit]),
    [[2, 2, 480, 'min'], [3, 0, null, 'count'], [4, 2, 2, 'count'], [5, 1, 540, 'min']]);
  assert.deepEqual(list(object.parse(result.conventions), 'series_filters').slice(-1)[0]?.where,
    { attributes: {}, min_duration_min: 540, min_duration_inclusive: true });
});

test('query, get_records and overview agree on live days, units, zeroes and incomplete nutrients after a zone change', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [
    { key: 'fixture_mass', name: 'Synthetic mass', description: 'Probe', category: 'body',
      unit: 'kg', display_unit: 'g', value_type: 'number', daily_reducer: 'last' },
    { key: 'fixture_nutrient', name: 'Synthetic nutrient', description: 'Probe', category: 'nutrient',
      unit: 'g', display_unit: 'mg', value_type: 'number', daily_reducer: 'sum' },
  ] });
  await call(client, 'record', { observations: [measure('fixture_mass', 0.001, `${d1}T03:30:00`, { unit: 'kg' })] });
  await call(client, 'set_context', { items: [{ kind: 'profile', body: { key: 'time_zone', value: 'America/New_York' } }] });
  const logged = await call(client, 'record', { observations: [
    measure('fixture_mass', 0.002, `${d2}T03:30:00`, { unit: 'kg' }),
    measure('fixture_mass', 100, `${d2}T22:00:00Z`, { unit: 'kg' }),
  ], events: [
    { kind: 'lab_draw', start: d2, time_precision: 'day', basis: 'lab',
      observations: [{ metric: 'fixture_mass', value: 0.003, unit: 'kg' }] },
    { kind: 'lab_draw', start: `${d2}T21:00Z`, basis: 'lab',
      observations: [{ metric: 'fixture_mass', value: 99, unit: 'kg' }] },
  ] });
  const [goodDraw, deletedDraw] = list(logged, 'events');
  const [, deletedObservation] = list(logged, 'observations');
  assert.ok(goodDraw && deletedDraw && deletedObservation);
  await call(client, 'amend', { changes: [
    { type: 'event', id: deletedDraw.id, delete: true }, { type: 'observation', id: deletedObservation.id, delete: true },
  ] });
  const portion = (value: number, basis = 'label') => ({
    name: 'Synthetic portion', basis, nutrients: { fixture_nutrient: { value, unit: 'g' } },
  });
  const other = { name: 'Unknown portion', basis: 'estimate', nutrients: {} };
  const meals = await call(client, 'log_intake', { meals: [
    { day: d0, slot: 'lunch', items: [portion(0)] },
    { day: d1, slot: 'lunch', items: [portion(0.1), portion(0.2, 'estimate'), other] },
    { day: d2, slot: 'lunch', items: [other] },
    { day: d1, slot: 'snack', items: [portion(100)] },
  ] });
  const unwanted = list(meals, 'meals')[3];
  assert.ok(unwanted);
  await call(client, 'amend', { changes: [{ type: 'event', id: unwanted.meal_id, delete: true }] });

  const args = { ...dateRange(d0, d2), bucket: 'day', series: [{ metric: 'fixture_mass' }, { metric: 'fixture_nutrient' }] };
  const result = await query(client, args);
  const read = await call(client, 'get_records', { ...dateRange(d0, d2), types: ['observation', 'intake'] });
  const observations = list(read, 'records').filter(row => row.type === 'observation');
  assert.deepEqual(observations.map(row => [row.day, row.value, row.unit, row.start_offset_min, row.time_precision]), [
    [d2, 3, 'g', -300, 'day'], [d1, 2, 'g', -300, 'exact'], [d0, 1, 'g', 0, 'exact'],
  ]);
  assert.equal(list(read, 'records').filter(row => row.type === 'intake').length, 5);
  for (const observation of observations) {
    const cell = findCell(result, { bucket: observation.day, series: 0 });
    assert.deepEqual([cell.mean, cell.unit, cell.n_days], [observation.value, observation.unit, 1]);
  }
  for (const date of [d0, d1, d2]) {
    const readDay = list(read, 'days').find(value => value.day === date);
    assert.ok(readDay);
    const overview = object.parse((await call(client, 'overview', { as_of_day: date })).today);
    assert.equal(overview.day, date);
    assert.deepEqual(overview.nutrients, readDay.nutrients);
    const amount = object.parse(overview.nutrients).fixture_nutrient;
    const cell = findCell(result, { bucket: date, series: 1 });
    if (date === d2) {
      assert.deepEqual([amount, cell.mean, cell.n_days, cell.complete_days, cell.by_basis], [undefined, null, 0, 0, {}]);
    } else {
      const value = object.parse(amount);
      assert.deepEqual([cell.mean, cell.unit, cell.n_days, cell.complete_days, cell.by_basis],
        [value.amount, value.unit, 1, date === d0 ? 1 : 0, value.by_basis]);
      assert.deepEqual(value.complete, date === d0);
      if (date === d0) assert.deepEqual([cell.mean, cell.basis_mix], [0, { label: null }]);
      else {
        assert.ok(Math.abs(z.number().parse(cell.mean) - 300) < 1e-9);
        assert.deepEqual(cell.by_basis, { label: 100, estimate: 200 });
      }
    }
  }
  const split = await query(client, { ...dateRange(d1), series: [{ metric: 'fixture_nutrient' }], split: [
    { when: [{ metric: 'fixture_nutrient', op: '>', value: 300, unit: 'mg' }] },
    { when: [{ metric: 'fixture_nutrient', op: '<=', value: 300, unit: 'mg' }] },
  ] });
  assert.deepEqual(list(split, 'cells').map(row => [row.group, row.n_days]), [[0, 0], [1, 1], [2, 0]]);
});

test('numeric event attributes, ISO weeks, calendar months and comparison periods use the same live records', async t => {
  const { client } = await setup(t);
  await call(client, 'record', { events: [
    { ...sauna('2001-02-28T15:00Z'), attributes: { degrees: 55, indoor: true } },
    { ...sauna(`${d0}T15:00Z`), attributes: { degrees: 65, indoor: true } },
    { ...sauna(`${d3}T15:00Z`), attributes: { degrees: 70, indoor: true } },
    { ...sauna(`${d3}T16:00Z`), attributes: { degrees: 90, indoor: true } },
    { ...sauna(`${d4}T15:00Z`), attributes: { degrees: 100, indoor: true } },
    { ...sauna(`${d4}T16:00Z`), attributes: { degrees: 130, indoor: 1 } },
  ] });
  const series = [{ event_kind: 'sauna', attribute: 'degrees', reducer: 'mean', where: { attributes: { indoor: true } } }];
  const weekly = await query(client, { ...dateRange(d3, d4), compare_to: dateRange('2001-02-28', d0), bucket: 'week', series });
  assert.deepEqual(list(weekly, 'cells').map(row => [row.period, row.bucket, row.mean, row.n_days, row.unit]), [
    ['current', '2001-02-26', 80, 1, '1'], ['current', d4, 100, 1, '1'],
    ['comparison', '2001-02-26', 60, 2, '1'],
  ]);
  const monthly = await query(client, { ...dateRange('2001-02-28', d4), bucket: 'month', series });
  assert.deepEqual(list(monthly, 'cells').map(row => [row.bucket, row.n_days, row.median]),
    [['2001-02-01', 1, 55], [d0, 3, 80]]);
});

test('metric reducers run before bucket statistics and affine display offsets do not shift spread', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [{ key: 'synthetic_temperature', name: 'Synthetic temperature',
    description: 'Fixture', category: 'other', unit: '°C', display_unit: '°F', value_type: 'number', daily_reducer: 'mean' }] });
  await call(client, 'record', { observations: [
    measure('synthetic_temperature', 10, `${d1}T12:00Z`, { unit: '°C' }),
    measure('synthetic_temperature', 20, `${d1}T13:00Z`, { unit: '°C' }),
    measure('synthetic_temperature', 25, `${d2}T12:00Z`, { unit: '°C' }),
  ] });
  const result = await query(client, { ...dateRange(d1, d2), series: [
    { metric: 'synthetic_temperature' }, { metric: 'synthetic_temperature', reducer: 'last' },
  ] });
  const dailyMean = first(result, 'cells');
  assert.deepEqual([dailyMean.n_days, dailyMean.unit], [2, '°F']);
  for (const [key, expected] of Object.entries({ mean: 68, median: 68, min: 59, max: 77, sd: 9 })) {
    assert.ok(Math.abs(z.number().parse(dailyMean[key]) - expected) < 1e-10, key);
  }
  const dailyLast = findCell(result, { series: 1 });
  assert.ok(Math.abs(z.number().parse(dailyLast.mean) - 72.5) < 1e-10);
});

test('query refuses over-long daily ranges, too many cells, text metrics and out-of-shape requests', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [{
    key: 'fixture_text', name: 'Synthetic text', description: 'Probe', category: 'other',
    unit: '1', value_type: 'text', daily_reducer: 'last',
  }] });
  const series = [{ metric: 'steps' }];
  const inputs: [ObjectRow, RegExp][] = [
    [{ ...dateRange('2001-01-01', '2001-05-01'), bucket: 'day', series }, /120 days.*coarser bucket/],
    [{ ...dateRange(d1), compare_to: dateRange('2001-01-01', '2001-05-01'), bucket: 'day', series }, /120 days/],
    [{ ...dateRange('2001-01-01', '2001-04-10'), bucket: 'day', series,
      split: Array.from({ length: 4 }, () => ({ when: [{ event_kind: 'sauna' }] })) }, /400 cells/],
    [{ ...dateRange(d1), series: [{ metric: 'fixture_text' }] }, /Text metric fixture_text.*get_records/],
    [{ ...dateRange(d1), series, split: [{ when: [{ metric: 'fixture_text', op: '<', value: 1 }] }] }, /Text metric fixture_text/],
    [{ ...dateRange(d1), series, correlate: { a: 0, b: 1 } }, /Correlation indices/],
    [{ ...dateRange(d1), series, sql: 'SELECT * FROM context_item' }, /Unrecognized key|sql/i],
    [{ ...dateRange(d1), series, dry_run: true }, /Unrecognized key|dry_run/i],
  ];
  for (const [args, reason] of inputs) {
    const reply = await client.callTool({ name: 'query', arguments: args });
    assert.equal(reply.isError, true, JSON.stringify(reply));
    assert.match(JSON.stringify(reply.structuredContent ?? reply.content), reason);
  }
  const boundary = await query(client, { ...dateRange('2001-01-01', '2001-04-30'), bucket: 'day', series });
  assert.equal(list(boundary, 'cells').length, 120);
  assert.ok(list(boundary, 'cells').every(row => row.mean === null && row.n_days === 0));
  const empty = await query(client, { ...dateRange('0001-01-01', '9999-12-31'), series });
  const missing = object.parse(first(object.parse(empty.conventions), 'outcomes').missing_days);
  assert.equal(missing.count, 3652059);
  assert.deepEqual([z.array(z.string()).parse(missing.items).length, missing.truncated, empty.truncated], [100, true, true]);
  assert.equal(z.array(z.string()).parse(missing.items)[0], '0001-01-01');
});

test('query keeps one snapshot and caps contributing sources while retaining each day’s source warning', async t => {
  const { home } = await setup(t);
  const db = connect(home);
  const writer = connect(home);
  t.after(() => { writer.close(); db.close(); });
  const hub = new HealthHub(db);
  const beforeRead = db.queryObservations.bind(db);
  db.queryObservations = (...args) => {
    db.queryObservations = beforeRead;
    writer.atomic(() => {
      const metric = writer.find('metric', { key: 'steps' });
      assert.ok(metric);
      for (let i = 0; i < 101; i++) {
        const source = writer.add('source', { key: `synthetic-${String(i).padStart(3, '0')}`, name: 'Synthetic feed', kind: 'adapter' });
        writer.add('observation', { source_id: source.id ?? null, metric_id: metric.id ?? null, basis: 'imported',
          day: d1, start_utc: `${d1}T18:00:00.000Z`, start_offset_min: 0, tz_assumed: 0, time_precision: 'exact', value_num: 1 });
      }
    });
    return beforeRead(...args);
  };
  const input = { ...dateRange(d1), series: [{ metric: 'steps' }, { metric: 'steps', reducer: 'last' }] };
  const before = hub.query(input);
  assert.deepEqual(before.cells.map(row => [row.n_days, row.mean]), [[0, null], [0, null]]);
  const after = hub.query(input);
  assert.deepEqual(after.cells.map(row => [row.n_days, row.mean]), [[1, 101], [1, 1]]);
  const first = after.cells[0]!;
  assert.deepEqual([first.sources.length, first.sources[0], first.sources[99], first.sources_truncated, after.truncated],
    [100, 'synthetic-000', 'synthetic-099', true, true]);
  assert.deepEqual(first.warning, { code: 'multiple_sources_on_same_day', days: 1 });
  assert.equal(writer.rows('observation').length, 101);
});

const fixtureMetric = (key: string, extras: ObjectRow = {}) => ({
  key, name: key, description: 'Synthetic metric', category: 'other', unit: '1',
  value_type: 'number', daily_reducer: 'last', ...extras,
});

async function queryRefusal(client: Client, args: ObjectRow) {
  const reply = await client.callTool({ name: 'query', arguments: args });
  assert.equal(reply.isError, true);
  const contents = z.array(z.object({ type: z.literal('text'), text: z.string() })).parse(reply.content);
  return { reply, text: contents.map(item => item.text).join('\n') };
}

test('query cutoffs distinguish nearby values and tolerate only rounding at the boundary', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [fixtureMetric('fixture_cutoff'), fixtureMetric('fixture_affine', {
    unit: 'shift', conversions: [{ unit: 'measured', factor: 0.1, offset: -0.3 }],
  })] });
  await call(client, 'record', {
    observations: [
      ...[1 - 5e-10, 1, 1 + 5e-10].flatMap((value, index) => {
        const at = `${[d1, d2, d3][index]}T12:00Z`;
        return [measure('fixture_cutoff', value, at), measure('steps', index + 1, at)];
      }),
      measure('fixture_affine', 3, `${d1}T12:00Z`, { unit: 'measured' }),
      measure('fixture_affine', 5e-17, `${d2}T12:00Z`, { unit: 'shift' }),
    ],
    events: [{ ...sauna(`${d1}T19:00Z`), end: `${d1}T20:00Z` }],
  });
  const groups = async (metric: string, value: number, unit: string, ops: string[]) => {
    const report = await query(client, { ...dateRange(d1, d3), series: [{ metric: 'steps' }],
      split: ops.map(op => ({ when: [{ metric, op, value, unit }] })) });
    return list(report, 'cells').map(row => [row.n_days, row.mean]);
  };
  assert.deepEqual(await groups('fixture_cutoff', 1, '1', ['<=', '>']), [[2, 1.5], [1, 3], [0, null]]);
  assert.deepEqual(await groups('fixture_cutoff', 1, '1', ['>=', '<']), [[2, 2.5], [1, 1], [0, null]]);
  assert.deepEqual(await groups('fixture_affine', 0, 'shift', ['>', '<=']), [[1, 2], [1, 1], [1, 3]]);
  const durationBounds = await query(client, { ...dateRange(d1), series: [60, 60 + 3e-8].map(min_duration_min => ({
    event_kind: 'sauna', measure: 'count', where: { min_duration_min },
  })) });
  assert.deepEqual(list(durationBounds, 'cells').map(row => [row.n_days, row.mean]), [[1, 1], [0, null]]);
});

test('query refuses a sum override with an offset display conversion', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [fixtureMetric('fixture_sum_offset', { unit: '°C', display_unit: '°F' }),
    fixtureMetric('fixture_sum_scale', { unit: 'kg', display_unit: 'g' })] });
  await call(client, 'record', { observations: [10, 20].flatMap((value, index) => {
    const at = `${d1}T1${index}:00Z`;
    return [measure('fixture_sum_offset', value, at, { unit: '°C' }),
      measure('fixture_sum_scale', value, at, { unit: 'kg' })];
  }) });
  const args = dateRange(d1);
  const { text } = await queryRefusal(client, { ...args, series: [{ metric: 'fixture_sum_offset', reducer: 'sum' }] });
  assert.match(text, /fixture_sum_offset.*sum.*offset|sum.*fixture_sum_offset.*offset/i);
  const supported = await query(client, { ...args, series: [
    { metric: 'fixture_sum_offset', reducer: 'mean' }, { metric: 'fixture_sum_scale', reducer: 'sum' },
  ] });
  assert.deepEqual(list(supported, 'cells').map(row => [row.unit, row.mean]), [['°F', 59], ['g', 30_000]]);
});

test('Spearman keeps unequal daily values distinct even when they are close', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [fixtureMetric('fixture_rank')] });
  await call(client, 'record', { observations: [1, 1 + 5e-10].flatMap((value, index) => {
    const at = `${[d1, d2][index]}T12:00Z`;
    return [measure('fixture_rank', value, at), measure('steps', index + 1, at)];
  }) });
  const report = await query(client, { ...dateRange(d1, d2), series: [{ metric: 'fixture_rank' }, { metric: 'steps' }],
    correlate: { a: 0, b: 1 } });
  const cell = first(report, 'correlations');
  assert.deepEqual([cell.n, cell.rho], [2, 1]);
});

test('query end statistics use the latest stored ends and their own wall clocks', async t => {
  const { client } = await setup(t);
  await call(client, 'record', { events: [
    { kind: 'sleep', start: `${d1}T23:00+02:00`, end: `${d2}T07:00+01:00`, basis: 'device' },
    { kind: 'sleep', start: `${d2}T05:30Z`, end: `${d2}T13:00Z`, basis: 'device' },
    { kind: 'sleep', start: `${d3}T10:00Z`, end: `${d3}T20:00Z`, basis: 'device' },
    { kind: 'sleep', start: `${d3}T23:00Z`, end: `${d4}T07:00Z`, basis: 'device' },
    { kind: 'sleep', start: d4, time_precision: 'day', end: `${d4}T14:00Z`, basis: 'self_report' },
  ] });
  const series = [{ event_kind: 'sleep', measure: 'end_local' }];
  const all = first(await query(client, { ...dateRange(d1, d3), series }), 'cells');
  assert.deepEqual([all.n_days, all.mean, all.median, all.min, all.max], [3, '09:00', '07:00', '07:00', '13:00']);
  const daily = await query(client, { ...dateRange(d1, d4), bucket: 'day', series });
  assert.deepEqual(list(daily, 'cells').map(row => [row.bucket, row.n_days, row.mean]),
    [[d1, 1, '07:00'], [d2, 1, '13:00'], [d3, 1, '07:00'], [d4, 1, '14:00']]);
  const filtered = first(await query(client, { ...dateRange(d4), series: [
    { ...series[0], where: { start_local_after: '04:00' } },
  ] }), 'cells');
  assert.deepEqual([filtered.n_days, filtered.mean], [0, null]);
});

test('query bounds refusal payloads by serialized byte length', async t => {
  const { client } = await setup(t);
  const args = dateRange(d1);
  const tool = (await client.listTools()).tools.find(tool => tool.name === 'query');
  assert.deepEqual(tool?.inputSchema.required, ['from_day', 'to_day', 'series']);
  const missing = await queryRefusal(client, { ...args, series: [{ metric: 'unmapped_fixture' }] });
  assert.match(missing.text, /Unknown metric unmapped_fixture/);
  assert.ok(object.parse(object.parse(missing.reply.structuredContent).error).unresolved);
  const huge = await queryRefusal(client, { ...args, series: [{ metric: '界'.repeat(750_000) }] });
  assert.ok(Buffer.byteLength(huge.text) <= 4 * 1024 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(huge.reply.structuredContent)) <= 4 * 1024 * 1024);
  assert.match(huge.text, /size.*budget/i);
  const invalid = await queryRefusal(client, { ...args, series: [{ metric: 'steps' }], ['界'.repeat(1_400_000)]: true });
  assert.equal(invalid.reply.structuredContent, undefined);
  assert.match(invalid.text, /size.*budget/i);
});

test('duration cells count omitted events, including days with no measurable duration', async t => {
  const { client } = await setup(t);
  await call(client, 'record', { events: [
    { kind: 'workout', start: `${d1}T14:00Z`, end: `${d1}T15:00Z`, basis: 'device', attributes: { activity: 'run' } },
    { kind: 'workout', start: `${d1}T18:00Z`, basis: 'self_report', attributes: { activity: 'run' } },
    { kind: 'workout', start: `${d1}T20:00Z`, basis: 'self_report', attributes: { activity: 'swim' } },
    { kind: 'workout', start: d2, end: `${d2}T14:00Z`, time_precision: 'day', basis: 'self_report', attributes: { activity: 'run' } },
  ] });
  const series = [{ event_kind: 'workout', measure: 'duration_min', where: { attributes: { activity: 'run' } } }];
  const report = await query(client, { ...dateRange(d1, d2), bucket: 'day', series });
  assert.deepEqual(list(report, 'cells').map(row => [row.bucket, row.n_days, row.mean, row.events_without_duration]),
    [[d1, 1, 60, 1], [d2, 0, null, 1]]);
  assert.deepEqual(list(object.parse(report.conventions), 'outcomes').map(row => row.missing_days),
    [{ count: 0, items: [], truncated: false }, { count: 1, items: [d2], truncated: false }]);
  const total = first(await query(client, { ...dateRange(d1, d2), series }), 'cells');
  assert.deepEqual([total.n_days, total.mean, total.events_without_duration], [1, 60, 2]);
  const minimum = first(await query(client, { ...dateRange(d1), series: [
    { ...series[0], where: { ...series[0]!.where, min_duration_min: 61 } },
  ] }), 'cells');
  assert.deepEqual([minimum.n_days, minimum.mean, minimum.events_without_duration], [0, null, 1]);
});

test('query group names identify the offset and distinguish repeated conditions', async t => {
  const { client } = await setup(t);
  await call(client, 'record', { events: [sauna(`${d1}T18:00Z`)],
    observations: [measure('steps', 17, `${d1}T12:00Z`), measure('steps', 24, `${d2}T12:00Z`)] });
  const condition = { when: [{ event_kind: 'sauna' }] };
  const report = await query(client, { ...dateRange(d1, d2), series: [{ metric: 'steps' }],
    split: [{ ...condition, offset_days: 1 }, condition, condition] });
  const names = list(object.parse(report.conventions), 'groups').map(group => group.name);
  assert.match(z.string().parse(names[0]), /1 day earlier/);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(list(report, 'cells').map(row => [row.group, row.n_days, row.mean]),
    [[0, 1, 24], [1, 1, 17], [2, 0, null], [3, 0, null]]);
});

test('clock windows wrap across day start and refuse empty bounds before reading records', async t => {
  const { client } = await setup(t, 0);
  await call(client, 'record', { events: [
    sauna(`${d1}T21:59Z`), sauna(`${d1}T22:00Z`), sauna(`${d1}T23:30Z`), sauna(`${d2}T01:30Z`), sauna(`${d2}T02:00Z`),
  ] });
  const series = [{ event_kind: 'sauna', measure: 'count', where: { start_local_after: '22:00', start_local_before: '02:00' } }];
  const matching = await query(client, { ...dateRange(d1, d2), bucket: 'day', series });
  assert.deepEqual(list(matching, 'cells').map(row => [row.bucket, row.n_days, row.mean]), [[d1, 1, 2], [d2, 1, 1]]);
  for (const where of [{ start_local_after: '22:00', start_local_before: '22:00' }, { start_local_before: '00:00' }]) {
    const empty = await queryRefusal(client, { ...dateRange(d3), series: [{ event_kind: 'sauna', measure: 'count', where }] });
    assert.match(empty.text, /empty clock window/i);
  }
  const split = await queryRefusal(client, { ...dateRange(d3), series,
    split: [{ when: [{ event_kind: 'sauna', where: { start_local_after: '22:00', start_local_before: '22:00' } }] }] });
  assert.match(split.text, /empty clock window/i);
});

test('qualified counts and split exclusions depend on readings used by each day reducer', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [
    fixtureMetric('fixture_extremum', { daily_reducer: 'max' }),
  ] });
  const exact = (value: number, date: string, time: string) => measure('fixture_extremum', value, `${date}T${time}Z`);
  await call(client, 'record', { observations: [
    { ...exact(5, d1, '10:00'), qualifier: '<' }, exact(30, d1, '11:00'),
    exact(2, d2, '10:00'), { ...exact(12, d2, '11:00'), qualifier: '>' },
    measure('steps', 17, `${d1}T12:00Z`), measure('steps', 19, `${d2}T12:00Z`),
  ] });
  const stats = await query(client, { ...dateRange(d1, d2), bucket: 'day',
    series: ['max', 'min', 'last', 'mean', 'sum'].map(reducer => ({ metric: 'fixture_extremum', reducer })) });
  assert.deepEqual(list(stats, 'cells').map(row => [row.bucket, row.series, row.mean, row.qualified_n]), [
    [d1, 0, 30, 0], [d1, 1, 5, 1], [d1, 2, 30, 0], [d1, 3, 17.5, 1], [d1, 4, 35, 1],
    [d2, 0, 12, 1], [d2, 1, 2, 0], [d2, 2, 12, 1], [d2, 3, 7, 1], [d2, 4, 14, 1],
  ]);
  const groups = await query(client, { ...dateRange(d1, d2), series: [{ metric: 'steps' }],
    split: [{ when: [{ metric: 'fixture_extremum', op: '>', value: 10 }] }] });
  assert.deepEqual(list(groups, 'cells').map(row => [row.group, row.n_days, row.mean]), [[0, 1, 17], [1, 0, null]]);
  assert.equal(first(object.parse(groups.conventions), 'periods').qualified_excluded_days, 1);
});

test('query conventions explain food completeness, daily events and exact attribute matching', async t => {
  const { client } = await setup(t);
  await call(client, 'log_intake', { meals: [{ day: d1, slot: 'snack', items: [
    { name: 'Fixture snack', basis: 'self_report', nutrients: { protein: { value: 5, unit: 'g' } } },
  ] }] });
  await call(client, 'record', { events: [
    { kind: 'workout', start: `${d1}T14:00Z`, end: `${d1}T14:30Z`, basis: 'device', attributes: { activity: 'run' } },
    { kind: 'workout', start: `${d1}T15:00Z`, end: `${d1}T16:00Z`, basis: 'device', attributes: { activity: 'run' } },
    { kind: 'workout', start: `${d1}T17:00Z`, end: `${d1}T18:00Z`, basis: 'device', attributes: { activity: 'Run' } },
  ] });
  const report = await query(client, { ...dateRange(d1), series: [{ metric: 'protein' },
    { event_kind: 'workout', measure: 'duration_min', where: { attributes: { activity: 'run' } } }] });
  const conventions = object.parse(report.conventions);
  assert.match(z.string().parse(conventions.nutrient_completeness), /logged food.*everything eaten/i);
  assert.match(z.string().parse(conventions.event_reduction), /count.*total duration.*earliest start.*latest end/i);
  assert.match(z.string().parse(conventions.attribute_filters), /exactly.*letter case/i);
  assert.deepEqual(list(report, 'cells').map(row => [row.n_days, row.mean, row.complete_days]), [[1, 5, 1], [1, 90, undefined]]);
});

test('start and end clock statistics follow the configured logical-day order', async t => {
  for (const example of [
    {
      hour: 4, start: ['23:00', '00:05'], end: ['23:45', '00:30'],
      startStats: ['23:33', '23:33', '23:00', '00:05', 32.5],
      endStats: ['00:08', '00:08', '23:45', '00:30', 22.5],
    },
    {
      hour: 6, start: ['23:10', '04:50'], end: ['23:50', '05:10'],
      startStats: ['02:00', '02:00', '23:10', '04:50', 170],
      endStats: ['02:30', '02:30', '23:50', '05:10', 160],
    },
  ]) {
    await t.test(`day starts at ${example.hour}:00`, async t => {
      const { client } = await setup(t, example.hour);
      await call(client, 'record', { events: [d1, d3].map((date, index) => ({
        kind: 'workout', basis: 'device', start: `${date}T${example.start[index]}Z`, end: `${date}T${example.end[index]}Z`,
      })) });
      const series = ['start_local', 'end_local'].map(measure => ({ event_kind: 'workout', measure }));
      const daily = await query(client, { ...dateRange(d1, d2), bucket: 'day', series });
      assert.deepEqual(list(daily, 'cells').map(row => [row.bucket, row.n_days, row.mean]), [
        [d1, 1, example.start[0]], [d1, 1, example.end[0]], [d2, 1, example.start[1]], [d2, 1, example.end[1]],
      ]);
      const combined = await query(client, { ...dateRange(d1, d2), series });
      const stats = list(combined, 'cells');
      assert.deepEqual(stats.map(row => [row.mean, row.median, row.min, row.max]), [
        example.startStats.slice(0, 4), example.endStats.slice(0, 4),
      ]);
      assert.ok(Math.abs(z.number().parse(stats[0]?.sd) - Number(example.startStats[4])) < 1e-9);
      assert.ok(Math.abs(z.number().parse(stats[1]?.sd) - Number(example.endStats[4])) < 1e-9);

      const lastHour = String(example.hour - 1).padStart(2, '0');
      await call(client, 'record', { events: [{ kind: 'workout', basis: 'device', start: `${d4}T22:00Z`,
        end: `${d5}T${lastHour}:59:59Z` }] });
      const late = await query(client, { ...dateRange(d1, d4), series });
      assert.equal(findCell(late, { series: 1 }).max, `${lastHour}:59`);
    });
  }
});

test('many decimal contributions at an inclusive cutoff agree with target bounds', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [fixtureMetric('fixture_decimal_sum', { unit: 'L', daily_reducer: 'sum' })] });
  const fixtures = [
    { day: d1, count: 31, value: 3.57, total: 110.67, steps: 81 },
    { day: d2, count: 100, value: 0.13, total: 13, steps: 93 },
  ];
  await call(client, 'set_context', { items: fixtures.map(({ day, total }) => ({
    kind: 'target', body: { metric: 'protein', min: total, max: total, unit: 'g' }, valid_from: day,
  })) });
  await call(client, 'log_intake', { meals: fixtures.map(({ day, count, value }) => ({
    day, slot: 'lunch', items: Array.from({ length: count }, () => ({
      name: 'Fixture portion', basis: 'label', nutrients: { protein: { value, unit: 'g' } },
    })),
  })) });
  await call(client, 'record', { observations: fixtures.flatMap(({ day, count, value, steps }) => [
    measure('steps', steps, `${day}T12:00Z`),
    ...Array.from({ length: count }, (_, index) => measure('fixture_decimal_sum', value,
      new Date(Date.parse(`${day}T12:00Z`) + index * 1000).toISOString(), { unit: 'L' })),
  ]) });
  const memberships = [];
  const targets = [];
  for (const { day, total } of fixtures) {
    const overview = await call(client, 'overview', { as_of_day: day });
    targets.push(first(object.parse(overview.today), 'targets').status);
    for (const [metric, unit] of [['protein', 'g'], ['fixture_decimal_sum', 'L']] as const) {
      for (const op of ['>=', '<=']) {
        const report = await query(client, { ...dateRange(day), series: [{ metric: 'steps' }],
          split: [{ when: [{ metric, op, value: total, unit }] }] });
        memberships.push(list(report, 'cells').map(row => [row.n_days, row.mean]));
      }
    }
  }
  assert.deepEqual({ memberships, targets }, {
    memberships: fixtures.flatMap(({ steps }) => Array.from({ length: 4 }, () => [[1, steps], [0, null]])),
    targets: ['within', 'within'],
  });
});

test('Spearman ties equal fibre totals and equally ranked readings within bound roundoff', async t => {
  const { client } = await setup(t);
  await call(client, 'define', { metrics: [fixtureMetric('fixture_equal_rank')] });
  await call(client, 'log_intake', { meals: [
    { day: d1, values: [0.1, 0.2, 0.3] }, { day: d2, values: [0.3, 0.2, 0.1] },
  ].map(({ day, values }) => ({
    day, slot: 'lunch', items: values.map(value => ({
      name: 'Fixture fibre', basis: 'label', nutrients: { fibre: { value, unit: 'g' } },
    })),
  })) });
  await call(client, 'record', { observations: [
    measure('steps', 4000, `${d1}T12:00Z`), measure('steps', 8000, `${d2}T12:00Z`),
    measure('fixture_equal_rank', 0.1 + 0.2, `${d1}T12:00Z`), measure('fixture_equal_rank', 0.3, `${d2}T12:00Z`),
  ] });
  const correlations = [];
  for (const metric of ['fibre', 'fixture_equal_rank']) {
    const report = await query(client, { ...dateRange(d1, d2), series: [{ metric }, { metric: 'steps' }],
      correlate: { a: 0, b: 1 } });
    const { n, rho } = first(report, 'correlations');
    correlations.push([n, rho]);
  }
  assert.deepEqual(correlations, [[2, null], [2, null]]);
});
