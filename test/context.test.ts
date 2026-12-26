import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { HealthHub } from '../src/core.ts';
import { numberField, openServiceDatabase } from '../src/db.ts';
import { ingest } from '../src/ingest.ts';

const day = '2000-03-03';
const priorDay = '2000-03-02';
const laterDay = '2000-03-04';
const fixedTime = Date.parse('2000-03-04T03:30:00Z');
const object = z.record(z.string(), z.unknown());
type ObjectRow = z.infer<typeof object>;

function list(row: ObjectRow, key: string) {
  return z.array(object).parse(row[key]);
}

function first(row: ObjectRow, key: string) {
  const result = list(row, key)[0];
  assert.ok(result, `Missing first result in ${key}`);
  return result;
}

function id(row: ObjectRow) {
  return z.int().positive().parse(row.id);
}

function database(home: string) {
  const previous = process.env.HEALTH_HUB_HOME;
  process.env.HEALTH_HUB_HOME = home;
  try {
    return openServiceDatabase();
  } finally {
    if (previous === undefined) delete process.env.HEALTH_HUB_HOME;
    else process.env.HEALTH_HUB_HOME = previous;
  }
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-context-'));
  const home = join(root, 'data');
  const env = { HEALTH_HUB_HOME: home };
  const initialized = spawnSync(process.execPath, ['src/hh.ts', 'init', '--time-zone', 'Etc/UTC'],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);
  const db = database(home);
  const zone = db.openContext('profile', 'time_zone')[0];
  assert.ok(zone);
  db.atomic(() => db.update('context_item', numberField(zone, 'id'), {
    valid_from: '1999-01-01', created_at: '1999-01-01T12:00:00.000Z',
  }));

  const clock = `data:text/javascript,${encodeURIComponent(`
    const NativeDate = Date;
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [${fixedTime}])); }
      static now() { return ${fixedTime}; }
    };
  `)}`;
  const client = new Client({ name: 'health-hub-context-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', clock, 'src/server.ts'], env,
  }));
  return { home, db, client };
}

async function call(client: Client, name: string, args: ObjectRow = {}) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(response.isError), false, JSON.stringify(response.content));
  return object.parse(response.structuredContent);
}

async function refuse(client: Client, name: string, args: ObjectRow, message: RegExp) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError, true, JSON.stringify(response));
  assert.match(JSON.stringify(response.structuredContent ?? response.content), message);
  return response;
}

function target(metric: string, min: number, max?: number, unit = 'g') {
  return { kind: 'target', body: { metric, min, ...(max === undefined ? {} : { max }), unit } };
}

function protein(amount: number, basis = 'label') {
  return { name: 'Synthetic food', basis, nutrients: { protein: { value: amount, unit: 'g' } } };
}

function supplement(name: string, amount: number, valid_from: string, nutrients?: ObjectRow, unit = 'capsule') {
  return { kind: 'supplement', valid_from, body: { name, amount, unit, basis: 'label', nutrients } };
}

test('supplements add to logged day totals, comparisons and target progress through MCP', async t => {
  const { client } = await setup(t);
  await call(client, 'set_context', { items: [
    supplement('Synthetic D softgel', 1, day, { 'vitamin D': { value: 2000, unit: 'IU' } }, 'softgel'),
    supplement('Synthetic mineral capsules', 2, day, { magnesium: { value: 120, unit: 'mg' } }),
    supplement('Synthetic herbal powder', 400, day, undefined, 'mg'),
    { ...target('vitamin_d', 50, undefined, 'µg'), valid_from: priorDay },
    { kind: 'target', valid_from: priorDay, body: { metric: 'magnesium', max: 130, unit: 'mg' } },
    { ...target('fibre', 5), valid_from: priorDay },
  ] });
  const food = { name: 'Synthetic lunch', basis: 'estimate', nutrients: {
    protein: { value: 12, unit: 'g' }, magnesium: { value: 25, unit: 'mg' }, fibre: { value: 3, unit: 'g' },
  } };
  const receipt = await call(client, 'log_intake', { meals: [
    { day: priorDay, slot: 'lunch', items: [food] },
    { day, slot: 'lunch', items: [food] },
    { day, slot: 'dinner', items: [protein(8)] },
  ] });
  const [before, logged] = list(receipt, 'days');
  assert.ok(before && logged);
  assert.equal(object.parse(object.parse(before.nutrients).magnesium).amount, 25);
  const nutrients = object.parse(logged.nutrients);
  assert.deepEqual(nutrients, {
    protein: { amount: 20, unit: 'g', by_basis: { label: 8, estimate: 12 }, complete: true },
    magnesium: { amount: 145, unit: 'mg', by_basis: { estimate: 25, label: 120 }, complete: false, supplements: 120 },
    vitamin_d: { amount: 50, unit: 'µg', by_basis: { label: 50 }, complete: false, supplements: 50 },
    fibre: { amount: 3, unit: 'g', by_basis: { estimate: 3 }, complete: false },
  });
  assert.deepEqual(Object.fromEntries(list(logged, 'targets').map(row => [row.metric, row.status])),
    { vitamin_d: 'within', magnesium: 'unknown', fibre: 'unknown' });
  const meals = list(receipt, 'meals');
  assert.deepEqual(object.parse(meals[1]?.nutrients).magnesium,
    { amount: 25, unit: 'mg', by_basis: { estimate: 25 }, complete: true });
  const records = await call(client, 'get_records', { types: ['intake'], from_day: day, to_day: day });
  assert.deepEqual(object.parse(first(records, 'days').nutrients), nutrients);
  assert.ok(list(records, 'records').every(row => !Object.hasOwn(object.parse(row.nutrients), 'vitamin_d')));
  assert.deepEqual((await call(client, 'overview', { as_of_day: day })).today, logged);
  const gap = await call(client, 'overview', { as_of_day: laterDay });
  assert.deepEqual(object.parse(gap.today).nutrients, {});
  assert.ok(!list(object.parse(gap.coverage), 'entries').some(row => row.key === 'vitamin_d'));
  const contexts = list(await call(client, 'get_records', { types: ['context'], kinds: ['supplement'] }), 'records');
  assert.equal(contexts.length, 3);
  const herb = contexts.find(row => object.parse(row.body).name === 'Synthetic herbal powder');
  assert.ok(herb);
  assert.deepEqual(herb.body, { name: 'Synthetic herbal powder', amount: 400, unit: 'mg', basis: 'label' });
  assert.ok(list(gap, 'context').some(row => row.id === herb.id));

  const result = await call(client, 'query', { from_day: priorDay, to_day: laterDay, series: [
    { metric: 'magnesium', supplements: false }, { metric: 'magnesium' }, { metric: 'vitamin_d' },
    { metric: 'magnesium', reducer: 'mean' }, { metric: 'magnesium', reducer: 'last' },
  ] });
  assert.deepEqual(list(result, 'series')[0], { metric: 'magnesium', reducer: 'sum', supplements: false });
  const cells = list(result, 'cells');
  assert.deepEqual(cells.map(row => [row.mean, row.n_days, row.complete_days, row.supplements]), [
    [25, 2, 1, undefined], [85, 2, 1, 120], [50, 1, 0, 50], [25, 2, 1, undefined], [25, 2, 1, undefined],
  ]);
  assert.deepEqual(cells[1]?.by_basis, { label: 120, estimate: 50 });
  assert.match(z.string().parse(object.parse(result.conventions).nutrient_completeness), /nutrient split conditions use the metric's daily reducer/i);
  const gapDays = object.parse(list(object.parse(result.conventions), 'outcomes')[1]?.missing_days);
  assert.deepEqual(gapDays.items, [laterDay]);
  const split = await call(client, 'query', { from_day: priorDay, to_day: laterDay,
    series: [{ metric: 'magnesium', supplements: false }],
    split: [{ when: [{ metric: 'magnesium', op: '>=', value: 130, unit: 'mg' }] }],
  });
  assert.deepEqual(list(split, 'cells').map(row => [row.mean, row.n_days]), [[25, 1], [25, 1]]);

  await call(client, 'record', { observations: [
    { metric: 'resting_heart_rate', at: `${priorDay}T12:00:00Z`, value: 71, unit: 'bpm', basis: 'device' },
    { metric: 'resting_heart_rate', at: `${day}T12:00:00Z`, value: 69, unit: 'bpm', basis: 'device' },
  ] });
  const comparison = await call(client, 'query', { from_day: day, to_day: laterDay,
    compare_to: { from_day: priorDay, to_day: priorDay }, series: [{ metric: 'resting_heart_rate' }] });
  assert.deepEqual(list(comparison, 'cells').map(row => [row.period, row.mean, row.n_days, row.supplements]),
    [['current', 69, 1, undefined], ['comparison', 71, 1, undefined]]);

  const dinner = list(records, 'records').find(row => row.food_name === 'Synthetic food');
  const lunch = list(records, 'records').find(row => row.id !== dinner?.id);
  assert.ok(dinner && lunch);
  await call(client, 'amend', { changes: [{ type: 'intake', id: id(dinner), delete: true }] });
  const remaining = object.parse((await call(client, 'overview', { as_of_day: day })).today);
  assert.deepEqual(object.parse(remaining.nutrients).magnesium,
    { amount: 145, unit: 'mg', by_basis: { estimate: 25, label: 120 }, complete: true, supplements: 120 });
  await call(client, 'amend', { changes: [{ type: 'intake', id: id(lunch), delete: true }] });
  assert.deepEqual(object.parse((await call(client, 'overview', { as_of_day: day })).today).nutrients, {});
});

test('nutrient queries include supplements only in daily sums', async t => {
  const { client } = await setup(t);
  await call(client, 'set_context', { items: [
    supplement('Synthetic mineral capsule', 1, day, { magnesium: { value: 12, unit: 'mg' } }),
  ] });
  const food = (value: number) => ({ name: 'Synthetic meal line', basis: 'estimate',
    nutrients: { magnesium: { value, unit: 'mg' } } });
  await call(client, 'log_intake', { meals: [
    { at: `${day}T12:00:00Z`, slot: 'lunch', items: [food(10)] },
    { at: `${day}T18:00:00Z`, slot: 'dinner', items: [food(30)] },
    { day: laterDay, slot: 'lunch', items: [protein(8)] },
  ] });
  const result = await call(client, 'query', { from_day: day, to_day: laterDay,
    series: ['sum', 'mean', 'min', 'max', 'last'].map(reducer => ({ metric: 'magnesium', reducer })) });
  const cells = list(result, 'cells');
  assert.deepEqual(cells.map(row => [row.mean, row.n_days, row.complete_days, row.by_basis, row.supplements]), [
    [32, 2, 1, { estimate: 40, label: 24 }, 24],
    ...[20, 10, 30, 30].map(value => [value, 1, 1, { estimate: 40 }, undefined]),
  ]);
  const meanOnly = await call(client, 'query', { from_day: day, to_day: day,
    series: [{ metric: 'magnesium', reducer: 'mean', supplements: true }] });
  assert.match(z.string().parse(object.parse(meanOnly.conventions).nutrient_completeness), /only.*sum.*include.*supplements/i);
});

test('nutrient warnings count food sources independently of supplement provenance', async t => {
  const { client, home } = await setup(t);
  await call(client, 'set_context', { items: [
    supplement('Synthetic mineral capsule', 1, day, { magnesium: { value: 100, unit: 'mg' } }),
  ] });
  const importedMeal = (date: string, value: number) => ({
    type: 'meal', source_key: date, data: { day: date, slot: 'lunch', items: [{
      source_key: `food-${date}`, name: 'Synthetic imported food', basis: 'imported',
      nutrients: { magnesium: { value, unit: 'mg' } },
    }] },
  });
  const alpha = await ingest({ key: 'synthetic-alpha', name: 'Synthetic source A' }, (async function* () {
    yield importedMeal(day, 50);
    yield importedMeal(laterDay, 30);
  })(), {}, database(home));
  const beta = await ingest({ key: 'synthetic-beta', name: 'Synthetic source B' }, (async function* () {
    yield importedMeal(laterDay, 25);
  })(), {}, database(home));
  assert.deepEqual([alpha.refused, beta.refused], [[], []]);
  const request = { from_day: day, to_day: laterDay, series: [{ metric: 'magnesium' }] };
  const daily = await call(client, 'query', { ...request, bucket: 'day' });
  assert.deepEqual(list(daily, 'cells').map(row => [row.mean, row.supplements, row.sources, row.warning]), [
    [150, 100, ['assistant', 'synthetic-alpha'], undefined],
    [155, 100, ['assistant', 'synthetic-alpha', 'synthetic-beta'], { code: 'multiple_sources_on_same_day', days: 1 }],
  ]);
  assert.deepEqual(first(await call(client, 'query', request), 'cells').warning,
    { code: 'multiple_sources_on_same_day', days: 1 });
});

test('supplements use canonical values and keep a dated history for changes, stops, deletes and restores', async t => {
  const { client, db } = await setup(t);
  const mineral = (name: string, from: string, value: number) =>
    supplement(name, 1, from, { 'vitamin D': { value, unit: 'IU', reported_value: value.toFixed(0) } }, ' softgel ');
  const name = 'Synthetic softgel';
  const initial = { items: [mineral(name, priorDay, 2000)], request_key: 'synthetic-first-supplement' };
  const preview = await call(client, 'set_context', { ...initial, dry_run: true });
  assert.equal(db.rows('context_item', { kind: 'supplement' }).length, 0);
  assert.deepEqual(db.rows('request_key'), []);
  const saved = await call(client, 'set_context', initial);
  assert.deepEqual(saved, { ...preview, dry_run: false });
  assert.deepEqual(await call(client, 'set_context', initial), saved);
  const old = first(saved, 'items');
  assert.deepEqual(old.body, { name, amount: 1, unit: ' softgel ', basis: 'label',
    nutrients: { vitamin_d: { value: 50, unit: 'µg', basis: 'label', reported_value: '2000', reported_unit: 'IU' } } });
  for (const date of [priorDay, day, laterDay]) {
    await call(client, 'log_intake', { meals: [{ day: date, slot: 'lunch', items: [protein(8)] }] });
  }
  const values = async () => {
    const result = await call(client, 'query', { from_day: priorDay, to_day: laterDay, bucket: 'day',
      series: [{ metric: 'vitamin_d' }] });
    return list(result, 'cells').map(row => row.mean);
  };
  assert.deepEqual(await values(), [50, 50, 50]);

  const refusal = await refuse(client, 'set_context', { items: [{ ...mineral(name, day, 2400), id: id(old) }] },
    /State the supplement again under the same name with the day the change starts\. For a mistaken entry, delete it and state it again\./);
  assert.ok(refusal.structuredContent);
  const changed = await call(client, 'set_context', { items: [mineral('ＳＹＮＴＨＥＴＩＣ softgel', day, 2400)] });
  const open = first(changed, 'items');
  assert.deepEqual([first(changed, 'closed').id, first(changed, 'closed').valid_to], [old.id, day]);
  assert.deepEqual(await values(), [50, 60, 60]);
  await refuse(client, 'set_context', { items: [mineral(name, priorDay, 3200)] },
    /on or after the open supplement starts/);
  await refuse(client, 'set_context', { items: [{ ...mineral(name, day, 3200), valid_to: laterDay }] },
    new RegExp(`overlaps context item ${open.id}`));

  const replacement = await call(client, 'set_context', { items: [mineral(name.toUpperCase(), day, 3200)] });
  const corrected = first(replacement, 'items');
  const closed = first(replacement, 'closed');
  assert.deepEqual([closed.id, closed.valid_from, closed.valid_to], [open.id, day, day]);
  assert.deepEqual(await values(), [50, 80, 80]);
  const bucket = first(await call(client, 'query', { from_day: priorDay, to_day: laterDay,
    series: [{ metric: 'vitamin_d' }] }), 'cells');
  assert.deepEqual([bucket.n_days, bucket.mean, bucket.supplements, bucket.sources], [3, 70, 210, ['assistant']]);
  const history = list(await call(client, 'get_records', { types: ['change'] }), 'records');
  const ended = history.find(row => row.table === 'context_item' && row.row_id === open.id && row.op === 'update');
  assert.ok(ended);
  const before = object.parse(ended.before);
  const after = object.parse(ended.after);
  assert.deepEqual([before.valid_to, after.valid_to, JSON.parse(z.string().parse(before.body))], [null, day, open.body]);
  assert.ok(history.some(row => row.table === 'context_item' && row.row_id === corrected.id && row.op === 'insert'));

  const stopped = first(await call(client, 'set_context', { items: [{ id: id(corrected), valid_to: laterDay }] }), 'items');
  assert.deepEqual([stopped.valid_to, stopped.body], [laterDay, corrected.body]);
  assert.deepEqual(await values(), [50, 80, null]);
  const amend = (record: ObjectRow, action: 'delete' | 'restore') =>
    ({ changes: [{ type: 'context', id: id(record), [action]: true }] });
  await call(client, 'amend', amend(corrected, 'delete'));
  assert.deepEqual(await values(), [50, null, null]);
  await call(client, 'amend', amend(corrected, 'restore'));
  assert.deepEqual(await values(), [50, 80, null]);
  await call(client, 'amend', amend(corrected, 'delete'));
  const restated = first(await call(client, 'set_context', { items: [mineral(name, day, 3600)] }), 'items');
  await refuse(client, 'amend', amend(corrected, 'restore'), new RegExp(`overlaps context item ${restated.id}`));
  assert.deepEqual(await values(), [50, 90, 90]);
  await call(client, 'amend', amend(restated, 'delete'));
  assert.deepEqual(await values(), [50, null, null]);
  await call(client, 'set_context', { items: [{ id: id(old), valid_to: null }] });
  assert.deepEqual(await values(), [50, 50, 50]);
});

test('an ended supplement can be corrected by deleting it and stating the same interval', async t => {
  const { client } = await setup(t);
  const entry = (value: number) =>
    ({ ...supplement('Synthetic mineral capsule', 1, day, { magnesium: { value, unit: 'mg' } }), valid_to: laterDay });
  const original = first(await call(client, 'set_context', { items: [entry(8)] }), 'items');
  await call(client, 'log_intake', { meals: [priorDay, day, laterDay].map(date => ({
    day: date, slot: 'lunch', items: [{
      name: 'Synthetic food', basis: 'estimate', nutrients: { magnesium: { value: 5, unit: 'mg' } },
    }],
  })) });
  const replacement = { items: [entry(11)] };
  await refuse(client, 'set_context', replacement,
    new RegExp(`overlaps context item ${original.id}.*delete it and state it again with start day ${day} and end day ${laterDay}`));
  const newer = first(await call(client, 'set_context', { items: [{ ...entry(20), valid_from: laterDay, valid_to: null }] }), 'items');
  const refusal = await refuse(client, 'set_context', { items: [{ ...entry(11), valid_to: null }] },
    /To correct an ended supplement, delete it and state it again with its start and end days\./);
  assert.equal(object.parse(object.parse(refusal.structuredContent).error).message,
    `Choose a start date on or after the open supplement starts (context item ${id(newer)}). To correct an ended supplement, delete it and state it again with its start and end days.`);
  const values = async () => list(await call(client, 'query', {
    from_day: priorDay, to_day: laterDay, bucket: 'day', series: [{ metric: 'magnesium' }],
  }), 'cells').map(row => row.mean);
  assert.deepEqual(await values(), [5, 13, 25]);
  await call(client, 'amend', { changes: [{ type: 'context', id: id(original), delete: true }] });
  const corrected = first(await call(client, 'set_context', replacement), 'items');
  assert.notEqual(corrected.id, original.id);
  assert.deepEqual([corrected.valid_from, corrected.valid_to], [day, laterDay]);
  assert.deepEqual(await values(), [5, 16, 25]);
});

test('supplement schemas advertise daily amounts and reject unusable nutrients without writing', async t => {
  const { client, db } = await setup(t);
  const { tools } = await client.listTools();
  const schema = (name: string) => JSON.stringify(tools.find(tool => tool.name === name)?.inputSchema);
  assert.match(schema('set_context'), /Amount taken each day/);
  assert.match(schema('set_context'), /Nutrients provided by the whole daily amount/);
  assert.match(schema('query'), /Only nutrient sums include supplements\. False reads food alone\./);
  assert.match(z.string().parse((await call(client, 'guide', { topic: 'Supplements' })).text), /whole daily amount/);
  await refuse(client, 'set_context', { items: [
    supplement('Synthetic softgel', 1, day, { vitamin_a: { value: 1000, unit: 'IU' } }),
  ] }, /No conversion from IU to µg/);
  await refuse(client, 'set_context', { items: [
    supplement('Synthetic test', 1, day, { serum_magnesium: { value: 2, unit: 'mg' } }),
  ] }, /Use a numeric nutrient metric for serum_magnesium/);
  await refuse(client, 'set_context', { items: [supplement('   ', 1, day)] }, /Provide a nonblank supplement name/);
  assert.equal(db.rows('context_item', { kind: 'supplement' }).length, 0);
  const metric = { key: 'synthetic_mineral', name: 'Synthetic mineral', description: '',
    category: 'nutrient', unit: 'mg', display_unit: 'g', value_type: 'number', daily_reducer: 'sum' };
  await call(client, 'define', { metrics: [metric] });
  const item = first(await call(client, 'set_context', { items: [
    supplement('Synthetic mineral capsule', 1, day, { synthetic_mineral: { value: 10, unit: 'mg', basis: 'estimate' } }),
  ] }), 'items');
  await call(client, 'set_context', { items: [
    supplement('Synthetic mineral lozenge', 1, day, { synthetic_mineral: { value: 20, unit: 'mg' } }, 'lozenge'),
  ] });
  const receipt = await call(client, 'log_intake', { meals: [{ day, slot: 'lunch', items: [protein(8)] }] });
  assert.deepEqual(object.parse(first(receipt, 'days').nutrients).synthetic_mineral,
    { amount: 0.03, unit: 'g', by_basis: { estimate: 0.01, label: 0.02 }, complete: false, supplements: 0.03 });
  const cell = first(await call(client, 'query', { from_day: day, to_day: day,
    series: [{ metric: 'synthetic_mineral' }] }), 'cells');
  assert.deepEqual([cell.mean, cell.supplements, cell.by_basis], [0.03, 0.03, { estimate: 0.01, label: 0.02 }]);
  await refuse(client, 'define', { metrics: [{ ...metric, unit: 'g' }] }, /Cannot change unit for synthetic_mineral/);
  await call(client, 'amend', { changes: [{ type: 'context', id: id(item), delete: true }] });
  const context = list(await call(client, 'get_records', { types: ['context'], kinds: ['supplement'] }), 'records');
  assert.equal(context.length, 1);
  assert.ok(context[0]);
  await call(client, 'amend', { changes: [{ type: 'context', id: id(context[0]), delete: true }] });
  await refuse(client, 'define', { metrics: [{ ...metric, unit: 'g' }] }, /Cannot change unit for synthetic_mineral/);
});

test('log_intake reports meal totals and reserves target progress for logical days', async t => {
  const { client, db } = await setup(t);
  const targets = list(await call(client, 'set_context', { items: [
    { ...target('protein', 0.01, 0.02, 'kg'), valid_from: day },
    { ...target('fibre', 3), valid_from: day },
    { ...target('sodium', 1), valid_from: laterDay },
  ] }), 'items');
  const [proteinTarget, fibreTarget] = targets;
  assert.ok(proteinTarget && fibreTarget);
  assert.deepEqual(proteinTarget.body, { metric: 'protein', min: 10, max: 20, unit: 'g' });
  const a = await call(client, 'log_intake', { meals: [{ day, slot: 'lunch', items: [protein(9)] }] });
  const firstMeal = first(a, 'meals');
  const firstDay = first(a, 'days');
  assert.equal(firstDay.day, day);
  assert.deepEqual(list(firstDay, 'targets').sort((x, y) => Number(x.target_id) - Number(y.target_id)), [
    { target_id: id(proteinTarget), metric: 'protein', unit: 'g', min: 10, max: 20, amount: 9, status: 'below' },
    { target_id: id(fibreTarget), metric: 'fibre', unit: 'g', min: 3, amount: null, status: 'unknown' },
  ]);
  assert.equal(Object.hasOwn(firstMeal, 'targets'), false);
  assert.equal(Object.hasOwn(firstMeal, 'targets_truncated'), false);

  const request = { request_key: 'synthetic-meal', meals: [{ at: 'now', slot: 'snack', items: [protein(4, 'estimate')] }] };
  const preview = await call(client, 'log_intake', { ...request, dry_run: true });
  assert.equal(db.rows('intake').length, 1);
  assert.deepEqual(db.rows('request_key'), []);
  const saved = await call(client, 'log_intake', request);
  assert.deepEqual({ ...preview, dry_run: false }, saved);
  const meal = first(saved, 'meals');
  const total = first(saved, 'days');
  const comparison = (row: ObjectRow) => list(row, 'targets').find(item => item.target_id === id(proteinTarget));
  assert.ok(z.int().positive().safeParse(meal.meal_id).success);
  assert.deepEqual([meal.day, total.day, comparison(total)?.amount, comparison(total)?.status,
    total.targets_truncated], [day, day, 13, 'within', false]);
  assert.equal(Object.hasOwn(meal, 'targets'), false);
  assert.equal(object.parse(object.parse(meal.nutrients).protein).amount, 4);
  assert.deepEqual(object.parse(total.nutrients).protein,
    { amount: 13, unit: 'g', by_basis: { label: 9, estimate: 4 }, complete: true });
  const excessive = await call(client, 'log_intake', { meals: [{ day, slot: 'dinner', items: [protein(9)] }] });
  assert.equal(comparison(first(excessive, 'days'))?.status, 'above');
  const partial = await call(client, 'log_intake', { meals: [{ day, slot: 'snack', items: [
    { name: 'Synthetic other food', basis: 'estimate', nutrients: { fibre: { value: 4, unit: 'g' } } },
  ] }] });
  const partialDay = first(partial, 'days');
  assert.deepEqual([comparison(partialDay)?.amount, comparison(partialDay)?.status], [22, 'unknown']);
  assert.deepEqual(object.parse(partialDay.nutrients).protein,
    { amount: 22, unit: 'g', by_basis: { label: 18, estimate: 4 }, complete: false });
  assert.deepEqual(list(partialDay, 'targets').find(item => item.target_id === id(fibreTarget)),
    { target_id: id(fibreTarget), metric: 'fibre', unit: 'g', min: 3, amount: 4, status: 'within' });
  assert.deepEqual((await call(client, 'overview')).today, partialDay);
});

test('opening a target closes the old one under its canonical metric and preserves history', async t => {
  const { client, db } = await setup(t);
  const entry = target('salt_equivalent', 2.54);
  const firstItem = first(await call(client, 'set_context', { items: [{ ...entry, valid_from: priorDay }] }), 'items');
  const previous = object.parse(firstItem.body);
  assert.deepEqual([previous.metric, previous.unit, firstItem.valid_from, firstItem.valid_to], ['sodium', 'mg', priorDay, null]);
  assert.ok(Math.abs(z.number().parse(previous.min) - 1000) < 1e-9);

  const request = { request_key: 'synthetic-target', items: [{ ...target('sodium', 2), valid_from: day }] };
  const preview = await call(client, 'set_context', { ...request, dry_run: true });
  assert.equal(db.openContext('target', 'sodium')[0]?.id, id(firstItem));
  const response = await call(client, 'set_context', request);
  assert.deepEqual({ ...preview, dry_run: false }, response);
  assert.deepEqual(await call(client, 'set_context', request), response);
  const next = first(response, 'items');
  const closed = first(response, 'closed');
  assert.deepEqual([closed.id, closed.valid_from, closed.valid_to, closed.body, next.valid_from, next.valid_to, next.body],
    [firstItem.id, priorDay, day, previous, day, null, { metric: 'sodium', min: 2000, unit: 'mg' }]);
  const inspectDay = async (date: string) => list(await call(client, 'get_records', {
    types: ['context'], kinds: ['target'], from_day: date, to_day: date,
  }), 'records').map(id);
  assert.deepEqual(await inspectDay(priorDay), [id(firstItem)]);
  assert.deepEqual(await inspectDay(day), [id(next)]);
  const history = list(await call(client, 'get_records', { types: ['change'] }), 'records');
  assert.ok(history.some(row => row.op === 'update' && row.table === 'context_item' && row.row_id === closed.id &&
    object.parse(row.before).valid_to === null && object.parse(row.after).valid_to === day));
});

test('context variants validate, edit, end, delete and restore without replacing an open zone or another open target', async t => {
  const { client, db } = await setup(t);
  const result = await call(client, 'set_context', { items: [
    { kind: 'goal', body: { text: 'Synthetic goal', metrics: ['Weight'] } },
    { kind: 'resource', body: { name: 'Synthetic resource', tags: ['sample'], location: 'Left shelf', note: 'Fixture' } },
    { kind: 'note', body: { text: 'Synthetic note' }, note: 'Keep this' },
  ] });
  const [goal, resource, note] = list(result, 'items');
  assert.ok(goal && resource && note);
  assert.deepEqual([goal.body, resource.body, note.valid_from, note.source, note.valid_to], [
    { text: 'Synthetic goal', metrics: ['body_mass'] },
    { name: 'Synthetic resource', tags: ['sample'], location: 'Left shelf', note: 'Fixture' }, day, 'assistant', null,
  ]);
  const ended = first(await call(client, 'set_context', { items: [{
    id: id(note), kind: 'note', body: { text: 'Corrected synthetic note' }, valid_to: laterDay,
  }] }), 'items');
  assert.deepEqual([ended.id, ended.valid_from, ended.valid_to, ended.note, ended.body],
    [note.id, day, laterDay, 'Keep this', { text: 'Corrected synthetic note' }]);
  for (const date of [day, laterDay]) {
    const active = await call(client, 'overview', { as_of_day: date });
    assert.equal(list(active, 'context').some(row => row.id === note.id), date === day);
  }
  await refuse(client, 'set_context', { items: [{ id: id(note), kind: 'goal', body: { text: 'Synthetic' } }] }, /cannot change its kind/);
  const deleted = first(await call(client, 'amend', { changes: [{ type: 'context', id: id(note), delete: true }] }), 'changes');
  assert.equal(object.parse(deleted.after).deleted_at, new Date(fixedTime).toISOString());
  const records = async (include_deleted = false) => list(await call(client, 'get_records', {
    types: ['context'], ids: [id(note)], include_deleted,
  }), 'records');
  assert.deepEqual(await records(), []);
  assert.deepEqual((await records(true))[0]?.body, ended.body);
  await call(client, 'amend', { changes: [{ type: 'context', id: id(note), restore: true }] });
  assert.deepEqual((await records()).map(row => [row.id, row.valid_to, row.body, row.deleted_at, row.deletion_id]),
    [[note.id, laterDay, ended.body, null, null]]);

  const zone = db.openContext('profile', 'time_zone')[0];
  assert.ok(zone);
  const blocked = async () => refuse(client, 'amend', { changes: [
    { type: 'context', id: id(resource), delete: true }, { type: 'context', id: numberField(zone, 'id'), delete: true },
  ] }, /Replace the open time_zone/);
  await blocked();
  assert.equal(db.find('context_item', { id: id(resource) })?.deleted_at, null);
  assert.equal((await call(client, 'overview')).time_zone, object.parse(JSON.parse(String(zone.body))).value);

  const open = first(await call(client, 'set_context', { items: [{ ...target('protein', 10), valid_from: day }] }), 'items');
  await call(client, 'amend', { changes: [{ type: 'context', id: id(open), delete: true }] });
  const successor = first(await call(client, 'set_context', { items: [{ ...target('protein', 20), valid_from: day }] }), 'items');
  await refuse(client, 'amend', { changes: [{ type: 'context', id: id(open), restore: true }] }, new RegExp(`context item ${successor.id}\\b`));
  const live = db.openContext('target', 'protein');
  assert.deepEqual(live.map(row => row.id), [id(successor)]);

  const invalid = await refuse(client, 'set_context', { items: [
    { kind: 'note', body: { text: 'Must roll back' } }, target('protein', 20, 10),
  ] }, /minimum exceeds maximum/);
  assert.ok(invalid.structuredContent);
  assert.ok(db.rows('context_item').every(row => !String(row.body).includes('Must roll back')));
  const mismatched = await refuse(client, 'set_context', { items: [{ kind: 'resource', body: { text: 'Invalid body' } }] },
    /at items\.0\.body\.name/);
  assert.equal(mismatched.structuredContent, undefined);
});

test('record requires explicit basis for attached observations while inheriting time and keeping source identity', async t => {
  const { client, db } = await setup(t);
  const drawInput = { kind: 'lab_draw', start: '2000-03-04T02:30:00+02:00', end: '2000-03-04T02:45:00+02:00',
    basis: 'lab', source_key: 'synthetic-draw' };
  const parent = first(await call(client, 'record', { events: [drawInput] }), 'events');
  const child = { event_id: id(parent), metric: 'Weight', unit: 'kg', value: 52, ref_low: 50, ref_high: 65,
    source_key: 'synthetic-analyte' };
  await refuse(client, 'record', { observations: [child] }, /at observations\.0\.basis/);
  assert.deepEqual(db.rows('observation'), []);
  const documented = { ...child, basis: 'self_report' };
  const request = { observations: [documented], request_key: 'synthetic-attach' };
  const preview = await call(client, 'record', { ...request, dry_run: true });
  assert.deepEqual(db.rows('observation'), []);
  const stored = await call(client, 'record', request);
  assert.deepEqual({ ...preview, dry_run: false }, stored);
  const observation = first(stored, 'observations');
  assert.deepEqual([observation.event_id, observation.metric, observation.value, observation.unit, observation.basis,
    observation.start_utc, observation.end_utc, observation.start_offset_min, observation.day, observation.ref_low, observation.ref_high],
  [parent.id, 'body_mass', 52, 'kg', 'self_report', '2000-03-04T00:30:00.000Z', '2000-03-04T00:45:00.000Z', 120, day, 50, 65]);
  assert.deepEqual(db.rows('observation').map(row => [row.id, row.event_id, row.start_utc, row.end_utc, row.day]),
    [[observation.id, parent.id, null, null, null]]);
  assert.deepEqual(await call(client, 'record', request), stored);
  const same = first(await call(client, 'record', { observations: [documented] }), 'observations');
  assert.equal(same.id, observation.id);
  const time = await refuse(client, 'record', { observations: [{ ...documented, at: 'now', tz: 'Etc/UTC' }] }, /observations/);
  assert.equal(time.structuredContent, undefined);
  const other = first(await call(client, 'record', { events: [{ ...drawInput, source_key: 'synthetic-other' }] }), 'events');
  await refuse(client, 'record', { observations: [{ ...documented, event_id: id(other) }] }, /already has different contents/);
  await refuse(client, 'record', { observations: [{ ...documented, source_key: 'must-roll-back' },
    { ...documented, event_id: 999, source_key: 'missing' }] }, /No live event with id 999/);
  assert.equal(db.rows('observation').length, 1);

  await call(client, 'amend', { changes: [{ type: 'event', id: id(parent), set: { start: '2000-03-02T10:00:00Z' } }] });
  const moved = first(await call(client, 'get_records', { types: ['observation'], ids: [id(observation)] }), 'records');
  assert.deepEqual([moved.id, moved.event_id, moved.start_utc, moved.day, moved.value],
    [observation.id, parent.id, '2000-03-02T10:00:00.000Z', priorDay, 52]);

  await call(client, 'amend', { changes: [{ type: 'event', id: id(parent), delete: true }] });
  await refuse(client, 'record', { observations: [{ ...documented, source_key: 'deleted' }] }, /No live event/);
  assert.deepEqual(list(await call(client, 'get_records', { types: ['observation'] }), 'records'), []);
  await call(client, 'amend', { changes: [{ type: 'event', id: id(parent), restore: true }] });
  const restored = first(await call(client, 'get_records', { types: ['observation'] }), 'records');
  assert.deepEqual([restored.id, restored.event_id], [observation.id, parent.id]);
  await call(client, 'record', { observations: Array.from({ length: 199 }, (_, index) => ({
    ...documented, source_key: `synthetic-more-${index}`, value: index,
  })) });
  const replay = first(await call(client, 'record', { events: [drawInput] }), 'events');
  assert.equal(replay.observations_truncated, true);
  const children = list(replay, 'observations');
  assert.equal(children.length, 199);
  assert.deepEqual(children.slice(0, 2).map(row => [row.id, row.value, row.event_id, row.day]),
    [[observation.id, 52, parent.id, priorDay], [id(observation) + 1, 0, parent.id, priorDay]]);
});

test('overview uses a fixture with 500 metrics and caps coverage, sources, context, import runs and nutrient progress', async t => {
  const { client, db } = await setup(t);
  const metricKey = (index: number) => `synthetic_metric_${String(index).padStart(3, '0')}`;
  const sourceKey = (index: number) => `synthetic_feed_${String(index).padStart(3, '0')}`;
  const importsAt = (index: number) => new Date(Date.UTC(2000, 2, 1, 12, index)).toISOString();
  const { latest, contextIds, targetIds } = db.atomic(() => {
    const assistant = db.find('source', { key: 'assistant' });
    const kind = db.find('event_kind', { key: 'lab_draw' });
    const meal = db.find('event_kind', { key: 'meal' });
    assert.ok(assistant && kind && meal);
    const source_id = numberField(assistant, 'id');
    const eventId = (kind_id: number, hour: number) => numberField(db.add('event', {
      kind_id, source_id, start_utc: `${day}T0${hour}:00:00.000Z`, start_offset_min: 0, day, time_precision: 'exact',
      tz_assumed: 0, basis: 'self_report',
    }), 'id');
    const drawId = eventId(numberField(kind, 'id'), 9);
    const mealId = eventId(numberField(meal, 'id'), 8);
    const intake = db.add('intake', { source_id, meal_event_id: mealId, food_name: 'Synthetic meal', basis: 'label' });
    const addContext = (kind: string, body: ObjectRow, valid_from = day) => numberField(db.add('context_item', {
      kind, body: JSON.stringify(body), valid_from, source_id, created_at: importsAt(0),
    }), 'id');
    const targetIds = [];
    const contextIds = [];
    let latest = 0;
    for (let index = 0; index < 500; index++) {
      const key = metricKey(index);
      const category = index < 101 ? 'nutrient' : index === 499 ? 'lab' : 'body';
      const metric_id = numberField(db.add('metric', {
        key, category, name: key, description: 'Synthetic metric', unit: 'g', value_type: 'number',
        daily_reducer: category === 'nutrient' ? 'sum' : 'last',
      }), 'id');
      if (category === 'nutrient') {
        const entry = { intake_id: intake.id ?? null, metric_id };
        db.add('intake_nutrient', { ...entry, basis: 'label', amount: 8 });
        db.add('intake_nutrient', { ...entry, basis: 'estimate', amount: 4 });
        targetIds.push(addContext('target', { metric: key, min: 10, max: 20, unit: 'g' }));
      } else if (category === 'body') {
        db.add('observation', { metric_id, source_id, value_num: index, basis: 'device',
          day: priorDay, start_utc: new Date(Date.UTC(2000, 2, 2, 9, 0, index)).toISOString(),
          start_offset_min: 0, time_precision: 'exact', tz_assumed: 0,
        });
      } else {
        latest = metric_id;
        db.add('observation', { metric_id, source_id, event_id: drawId, value_num: 42, basis: 'lab' });
      }
    }
    for (let index = 0; index < 101; index++) {
      const source = numberField(db.add('source', { key: sourceKey(index), name: 'Synthetic import source', kind: 'adapter' }), 'id');
      db.add('observation', { metric_id: latest, source_id: source, value_num: index, basis: 'imported',
        day: priorDay, start_utc: `${priorDay}T08:15:00.000Z`, start_offset_min: 0, time_precision: 'exact', tz_assumed: 0,
      });
      if (index < 21) db.add('import_run', { source_id: source, started_at: importsAt(index),
        finished_at: importsAt(index + 1), dry_run: 0, refused_items: index, conflicts: 21 - index });
      if (index === 20) {
        db.add('import_run', { source_id: source, started_at: importsAt(100), dry_run: 1, refused_items: 99, conflicts: 99 });
        db.add('import_run', { source_id: source, started_at: importsAt(1), dry_run: 0, refused_items: 999, conflicts: 999 });
      }
    }
    for (let index = 0; index < 5; index++) contextIds.push(addContext('note', { text: `Synthetic note ${index}` }));
    addContext('note', { text: 'Synthetic future note' }, laterDay);
    const deleted = addContext('note', { text: 'Synthetic deleted note' });
    db.update('context_item', deleted, { deleted_at: importsAt(0), deletion_id: 'synthetic' });
    return { latest, contextIds, targetIds };
  });

  const archived = first(await call(client, 'record', { observations: [{
    metric: metricKey(499), value: 99, unit: 'g', at: `${laterDay}T19:00:00Z`, basis: 'lab',
  }] }), 'observations');
  await call(client, 'amend', { changes: [{ type: 'observation', id: id(archived), delete: true }] });
  const overview = await call(client, 'overview');
  assert.deepEqual([overview.day, overview.day_start_hour, overview.context_truncated, overview.last_imports_truncated],
    [day, 4, true, true]);
  const context = list(overview, 'context');
  assert.equal(context.length, 100);
  const [zone] = db.openContext('profile', 'time_zone');
  assert.equal(context[0]?.id, zone?.id);
  assert.deepEqual(context.slice(1, 6).map(id), [...contextIds].reverse());
  assert.deepEqual(context.slice(6).map(id), targetIds.slice(-94).reverse());
  const coverage = object.parse(overview.coverage);
  assert.deepEqual([coverage.more, coverage.truncated, coverage.categories_truncated], ['find_vocabulary', true, false]);
  assert.deepEqual(coverage.categories, [
    { category: 'body', entries: 398, records: 398 },
    { category: 'event_kind', entries: 2, records: 2 },
    { category: 'lab', entries: 1, records: 102 },
    { category: 'nutrient', entries: 101, records: 101 },
  ]);
  const entries = list(coverage, 'entries');
  assert.deepEqual(entries.map(row => row.key), [
    'lab_draw', metricKey(499), 'meal', ...Array.from({ length: 27 }, (_, index) => metricKey(index)),
  ]);
  const newest = entries[1];
  assert.deepEqual(newest, {
    vocab: 'metric', key: metricKey(499), category: 'lab', count: 102, first_day: priorDay, last_day: day,
    sources: ['assistant', ...Array.from({ length: 99 }, (_, index) => sourceKey(index))], sources_truncated: true,
  });
  assert.deepEqual(entries[3], {
    vocab: 'metric', key: metricKey(0), category: 'nutrient', count: 1, first_day: day, last_day: day,
    sources: ['assistant'], sources_truncated: false,
  });
  assert.equal(db.find('metric', { key: metricKey(499) })?.id, latest);
  assert.deepEqual(list(overview, 'last_imports'), Array.from({ length: 20 }, (_, offset) => {
    const index = 20 - offset;
    return { source: sourceKey(index), started_at: importsAt(index), finished_at: importsAt(index + 1), refused_items: index, conflicts: 21 - index, failed: false };
  }));
  const today = object.parse(overview.today);
  assert.deepEqual([today.day, today.nutrients_truncated, today.targets_truncated], [day, true, true]);
  const totals = object.parse(today.nutrients);
  assert.equal(Object.keys(totals).length, 100);
  assert.deepEqual(totals[metricKey(0)], { amount: 12, unit: 'g', by_basis: { label: 8, estimate: 4 }, complete: true });
  const targets = list(today, 'targets');
  assert.equal(targets.length, 100);
  assert.deepEqual(targets.map(row => row.target_id), targetIds.slice(-100).reverse());
  assert.deepEqual(targets[0], {
    target_id: targetIds[100], metric: metricKey(100), unit: 'g', min: 10, max: 20, amount: 12, status: 'within',
  });
});

test('overview shows the latest import report counts, including unclassified refusals and omitted-child conflicts', async t => {
  const { client, db, home } = await setup(t);
  const source = { key: 'synthetic_report_source', name: 'Synthetic source' };
  const event = { type: 'event', source_key: 'sample-parent',
    data: { kind: 'lab_draw', basis: 'lab', start: `${day}T15:00:00Z`, observations: [
      { metric: 'body_mass', value: 50, unit: 'kg', source_key: 'sample-child' },
    ] } };
  const run = (items: unknown[], dry_run = false) => ingest(source, (async function* () {
    yield* items;
  })(), { dry_run }, database(home));
  const initial = await run([event, { type: 'invalid-fixture' }, { type: 'invalid-fixture' }]);
  assert.equal(initial.refused.length, 2);
  const child = first(await call(client, 'get_records', { types: ['observation'] }), 'records');
  await call(client, 'amend', { changes: [{ type: 'observation', id: id(child), set: { note: 'Synthetic correction' } }] });
  const next = { ...event, data: { ...event.data, observations: [] } };
  const latest = await run([next, { type: 'invalid-fixture' }]);
  assert.deepEqual([latest.refused.length, latest.conflicts.length], [1, 1]);
  assert.equal(latest.counts.reduce((total, row) => total + row.conflicts + row.refused, 0), 0);
  const rows = db.rows('import_run');
  assert.ok(rows[1]);
  await run([{ type: 'invalid-fixture' }, { type: 'invalid-fixture' }, { type: 'invalid-fixture' }], true);
  assert.equal(db.rows('import_run').length, 2);
  assert.deepEqual(list(await call(client, 'overview'), 'last_imports'), [
    { source: source.key, started_at: rows[1].started_at, finished_at: rows[1].finished_at, refused_items: 1, conflicts: 1, failed: false },
  ]);
  const legacy = db.add('source', { key: 'legacy_fixture', name: 'Legacy fixture', kind: 'adapter' });
  db.add('import_run', { source_id: legacy.id ?? null, started_at: `${day}T03:00:00Z`, dry_run: 0 });
  assert.deepEqual(list(await call(client, 'overview'), 'last_imports')[1], {
    source: 'legacy_fixture', started_at: `${day}T03:00:00Z`, finished_at: null, refused_items: null, conflicts: null, failed: null,
  });
});

test('overview uses one read snapshot for settings, context, coverage and totals', async t => {
  const { home, db } = await setup(t);
  const writer = database(home);
  t.after(() => writer.close());
  const edit = new HealthHub(writer, () => new Date(fixedTime));
  const overview = new HealthHub(db, () => new Date(fixedTime));
  const original = db.coverage.bind(db);
  db.coverage = (limit, sourceLimit) => {
    db.coverage = original;
    edit.setContext({ items: [target('protein', 10)] });
    edit.logIntake({ meals: [{ day, slot: 'lunch', items: [protein(13)] }] });
    return original(limit, sourceLimit);
  };
  const before = overview.overview({});
  assert.deepEqual(before.coverage.entries, []);
  assert.deepEqual([before.today.nutrients, before.today.targets], [{}, []]);
  const after = overview.overview({});
  assert.deepEqual(list(after.coverage, 'entries').map(row => [row.key, row.count]), [['meal', 1], ['protein', 1]]);
  const [stored] = db.openContext('target', 'protein');
  assert.ok(stored);
  assert.deepEqual(after.today.targets, [
    { target_id: stored.id, metric: 'protein', min: 10, unit: 'g', amount: 13, status: 'within' },
  ]);
  assert.ok(list(after, 'context').some(row => row.id === stored.id));
});

test('an existing target fixes its metric meaning and open replacement clamps a backdated profile', async t => {
  const { client, db } = await setup(t);
  const definition = { key: 'synthetic_target', name: 'Synthetic target metric', category: 'nutrient',
    description: 'Synthetic fixture', unit: 'g', value_type: 'number', daily_reducer: 'sum' };
  await call(client, 'define', { metrics: [definition] });
  await call(client, 'set_context', { items: [target(definition.key, 3)] });
  await refuse(client, 'define', { metrics: [{ ...definition, unit: 'mg' }] }, /Cannot change unit/);
  assert.deepEqual(db.openContext('target', definition.key).map(row => JSON.parse(String(row.body))),
    [{ metric: definition.key, min: 3, unit: 'g' }]);
  const profile = (value: string, valid_from: string) => ({ kind: 'profile', body: { key: 'synthetic_profile', value }, valid_from });
  const existing = first(await call(client, 'set_context', { items: [profile('Original', day)] }), 'items');
  const replacement = await call(client, 'set_context', { items: [profile('Replacement', priorDay)] });
  const previous = first(replacement, 'closed');
  assert.deepEqual([previous.id, previous.valid_from, previous.valid_to, previous.body],
    [existing.id, day, day, { key: 'synthetic_profile', value: 'Original' }]);
  const current = first(replacement, 'items');
  assert.deepEqual([current.valid_from, current.valid_to, current.body],
    [priorDay, null, { key: 'synthetic_profile', value: 'Replacement' }]);
  const listValue = Array.from({ length: 100 }, (_, index) => index);
  const long = first(await call(client, 'set_context', { items: [{
    kind: 'profile', body: { key: 'synthetic_large_profile', value: listValue },
  }] }), 'items');
  const snapshot = await call(client, 'overview', { as_of_day: laterDay });
  const projected = list(snapshot, 'context').find(row => row.id === long.id);
  assert.ok(projected);
  assert.deepEqual([projected.body, projected.body_truncated],
    [{ key: 'synthetic_large_profile', value: listValue }, undefined]);
  assert.equal(db.openContext('profile', 'synthetic_large_profile')[0]?.body,
    JSON.stringify({ key: 'synthetic_large_profile', value: listValue }));
});

test('decimal totals at either target bound are within the target', async t => {
  const { client } = await setup(t);
  for (const [date, limit, parts, statuses] of [
    [day, target('protein', 0.3, 0.3), [0.1, 0.2], ['within', 'above']],
    [laterDay, target('protein', 0.8), [0.1, 0.7], ['within', 'below']],
  ] as const) {
    const saved = first(await call(client, 'set_context', { items: [{ ...limit, valid_from: date }] }), 'items');
    const report = await call(client, 'log_intake', { meals: [{ day: date, slot: 'lunch', items: parts.map(value => protein(value)) }] });
    for (const row of [first(report, 'days'),
      object.parse((await call(client, 'overview', { as_of_day: date })).today)]) {
      const progress = first(row, 'targets');
      assert.deepEqual([progress.target_id, progress.unit, progress.amount, progress.status],
        [saved.id, 'g', parts[0] + parts[1], statuses[0]]);
    }
    const [outsideDay, outside] = date === day ? [date, 0.01] : ['2000-03-05', 0.79];
    const separateMeal = await call(client, 'log_intake', { meals: [{
      day: outsideDay, slot: 'snack', items: [protein(outside)],
    }] });
    const stillOutside = first(separateMeal, 'days');
    assert.equal(first(stillOutside, 'targets').status, statuses[1]);
  }
});

test('ending a context item by id preserves the entire stored body', async t => {
  const { client, db } = await setup(t);
  const tags = Array.from({ length: 100 }, (_, index) => `tag-${index}`);
  const body = { name: 'Synthetic resource', tags, location: 'Shelf' };
  const item = first(await call(client, 'set_context', { items: [{ kind: 'resource', body, valid_from: day }] }), 'items');
  assert.deepEqual(item.body, body);
  const key = id(item);
  const original = db.find('context_item', { id: key });
  assert.ok(original);
  const end = { items: [{ id: key, valid_to: laterDay }], request_key: 'end-synthetic-resource' };
  const preview = first(await call(client, 'set_context', { ...end, dry_run: true }), 'items');
  assert.deepEqual([preview.id, preview.kind, preview.valid_to, preview.body], [key, 'resource', laterDay, body]);
  assert.deepEqual(db.find('context_item', { id: key }), original);
  const receipt = await call(client, 'set_context', end);
  assert.equal(first(receipt, 'items').valid_to, laterDay);
  assert.deepEqual(await call(client, 'set_context', end), receipt);
  assert.equal(db.find('context_item', { id: key })?.body, original.body);
  await refuse(client, 'set_context', { items: [{ id: key, kind: 'goal', valid_to: laterDay }] }, /cannot change its kind/);
  const zone = db.openContext('profile', 'time_zone')[0];
  assert.ok(zone);
  await refuse(client, 'set_context', { items: [{ id: numberField(zone, 'id'), valid_to: laterDay }] }, /time_zone/);
  const replaced = first(await call(client, 'set_context', { items: [{
    id: key, kind: 'resource', body: { name: 'Replacement resource' },
  }] }), 'items');
  assert.deepEqual([replaced.body, replaced.valid_to], [{ name: 'Replacement resource' }, laterDay]);
});

test('default overview lists the open time-zone profile across the logical day boundary', async t => {
  const { client } = await setup(t);
  const change = await call(client, 'set_context', { items: [{
    kind: 'profile', body: { key: 'time_zone', value: 'Atlantic/Cape_Verde' },
  }] });
  const open = first(change, 'items');
  const closed = first(change, 'closed');
  const view = await call(client, 'overview');
  assert.deepEqual([view.day, view.time_zone, open.valid_from], [day, 'Atlantic/Cape_Verde', day]);
  const zones = (value: ObjectRow) => list(value, 'context').filter(row => object.parse(row.body).key === 'time_zone');
  assert.deepEqual(zones(view).map(row => [row.id, row.body, row.valid_to]), [[open.id, open.body, null]]);
  const historical = await call(client, 'overview', { as_of_day: day });
  assert.equal(closed.valid_to, day);
  assert.deepEqual(zones(historical).map(row => [row.id, row.body, row.valid_to]), [[open.id, open.body, null]]);
  const event = first(await call(client, 'record', { events: [{ kind: 'lab_draw', start: 'now', basis: 'lab' }] }), 'events');
  assert.deepEqual([event.day, event.start_offset_min], [day, -60]);

  const tomorrow = first(await call(client, 'set_context', { items: [{
    kind: 'profile', body: { key: 'time_zone', value: 'Etc/UTC' }, valid_from: laterDay,
  }] }), 'items');
  const current = await call(client, 'overview');
  assert.equal(current.day, day);
  assert.deepEqual(zones(current).map(id), [id(tomorrow)]);
  assert.deepEqual(zones(await call(client, 'overview', { as_of_day: day })).map(id), [id(open)]);
});

test('context round-trips user-owned JSON with truncation-like keys', async t => {
  const { client, db } = await setup(t);
  const entries = Array.from({ length: 100 }, (_, index) => index);
  const value = { entries, entries_truncated: 'User-owned value', ignored_truncated: false };
  const profile = { key: 'synthetic_profile', value };
  const saved = first(await call(client, 'set_context', { items: [{ kind: 'profile', body: profile, valid_from: day }] }), 'items');
  const read = first(await call(client, 'get_records', { types: ['context'], ids: [id(saved)] }), 'records');
  const overview = list(await call(client, 'overview', { as_of_day: day }), 'context').find(row => row.id === saved.id);
  assert.ok(overview);
  const projected = profile;
  for (const row of [saved, read, overview]) {
    assert.deepEqual([row.body, row.body_truncated], [projected, undefined]);
  }
  const stored = db.find('context_item', { id: id(saved) });
  assert.deepEqual(JSON.parse(z.string().parse(stored?.body)), profile);
  const replayed = first(await call(client, 'set_context', { items: [{
    id: id(saved), kind: 'profile', body: read.body,
  }] }), 'items');
  assert.deepEqual(replayed.body, projected);
  assert.deepEqual(JSON.parse(z.string().parse(db.find('context_item', { id: id(saved) })?.body)), projected);
});

test('set_context refuses bodies and notes that exceed readback limits before writing', async t => {
  const { client, db } = await setup(t);
  const properties = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`key-${index}`, index]));
  const entry = { kind: 'note', body: { text: 'Small synthetic note' } };
  const before = db.rows('context_item');
  for (const [item, pattern] of [
    [{ kind: 'profile', body: { key: 'synthetic_large_object', value: properties } }, /8192 bytes/],
    [{ kind: 'note', body: { text: '界'.repeat(3000) } }, /8192 bytes/],
    [{ ...entry, note: '界'.repeat(3000) }, /8192 bytes/],
    [{ kind: 'profile', body: { key: 'synthetic_array', value: { nested: [Array.from({ length: 101 }, () => 1)] } } }, /100 entries/],
  ] as const) {
    await refuse(client, 'set_context', { items: [entry, item] }, pattern);
    assert.deepEqual(db.rows('context_item'), before);
    assert.deepEqual(db.rows('change_log'), []);
  }
  const prefix = JSON.stringify({ text: '' }).length;
  const exact = { text: 'a'.repeat(8192 - prefix) };
  const saved = first(await call(client, 'set_context', { items: [{ kind: 'note', body: exact }] }), 'items');
  assert.deepEqual(saved.body, exact);
  assert.deepEqual(first(await call(client, 'get_records', { types: ['context'], ids: [saved.id] }), 'records').body, exact);
  const context = list(await call(client, 'overview'), 'context').find(row => row.id === saved.id);
  assert.deepEqual(context?.body, exact);
  const change = first(await call(client, 'get_records', { types: ['change'] }), 'records');
  assert.deepEqual(JSON.parse(z.string().parse(object.parse(change.after).body)), exact);
});

test('overview distinguishes unfinished, failed and clean import runs from the same source', async t => {
  const { client, home } = await setup(t);
  const adapter = join(home, '..', 'probe.mjs');
  const run = (read: string) => {
    writeFileSync(adapter, `export default { source: { key: 'synthetic_probe', name: 'Synthetic probe' },
      async *read() { ${read} } };`);
    return spawnSync(process.execPath, ['src/hh.ts', 'import', adapter], {
      env: { ...process.env, HEALTH_HUB_HOME: home }, encoding: 'utf8',
    });
  };
  const last = async () => first(await call(client, 'overview'), 'last_imports');
  const clean = run('');
  assert.equal(clean.status, 0, clean.stderr);
  const cleanRun = await last();
  const failed = run("throw new Error('Synthetic adapter error\\nSecond line');");
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /Synthetic adapter error/);
  const failedRun = await last();
  assert.deepEqual([cleanRun.source, cleanRun.refused_items, cleanRun.conflicts, cleanRun.failed],
    ['synthetic_probe', 0, 0, false]);
  assert.deepEqual([failedRun.source, failedRun.refused_items, failedRun.conflicts, failedRun.failed],
    ['synthetic_probe', 0, 0, true]);
  assert.doesNotMatch(JSON.stringify(failedRun), /Synthetic adapter error|Second line/);
  assert.equal(typeof cleanRun.finished_at, 'string');
  assert.equal(typeof failedRun.finished_at, 'string');

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const running = ingest({ key: 'synthetic_probe', name: 'Synthetic probe' }, (async function* () {
    entered.resolve();
    await release.promise;
  })(), {}, database(home));
  try {
    await entered.promise;
    const unfinished = await last();
    assert.deepEqual([unfinished.source, unfinished.finished_at, unfinished.refused_items, unfinished.conflicts, unfinished.failed],
      ['synthetic_probe', null, null, null, null]);
  } finally {
    release.resolve();
    await running;
  }
});

test('context defaults use the same logical day as overview before the boundary', async t => {
  const { client } = await setup(t);
  const profile = (value: string) => ({ kind: 'profile', body: { key: 'synthetic_food_preference', value } });
  const old = first(await call(client, 'set_context', { items: [{ ...profile('Before'), valid_from: priorDay }] }), 'items');
  const replacement = await call(client, 'set_context', { items: [profile('After'), target('protein', 10)] });
  const overview = await call(client, 'overview');
  assert.equal(overview.day, day);
  assert.deepEqual(list(replacement, 'items').map(row => row.valid_from), [day, day]);
  assert.equal(first(replacement, 'closed').valid_to, day);
  assert.ok(list(overview, 'context').some(row => row.id === first(replacement, 'items').id));
  assert.ok(!list(overview, 'context').some(row => row.id === old.id));
});

test('context refuses overlapping target and profile intervals and names the conflicting item', async t => {
  const { client, db } = await setup(t);
  const set = async (data: ObjectRow) => first(await call(client, 'set_context', { items: [data] }), 'items');
  const firstTarget = await set({ ...target('protein', 10), valid_from: priorDay });
  const next = await set({ ...target('PROTEIN', 20), valid_from: day });
  const profile = (value: string) => ({ kind: 'profile', body: { key: 'synthetic_overlap', value } });
  const oldProfile = await set({ ...profile('Initial'), valid_from: priorDay });
  const openProfile = await set({ ...profile('Future'), valid_from: laterDay });
  const before = db.rows('context_item');
  await refuse(client, 'set_context', { items: [{ id: firstTarget.id, valid_to: laterDay }] }, new RegExp(`item ${next.id}\\b`));
  await refuse(client, 'set_context', { items: [{ ...target('protein', 25), id: next.id, valid_from: priorDay }] },
    new RegExp(`item ${firstTarget.id}\\b`));
  await refuse(client, 'set_context', { items: [{ ...profile('Backdated'), valid_from: day }] },
    new RegExp(`item ${oldProfile.id}\\b`));
  await refuse(client, 'set_context', { items: [{ ...target('protein', 12), valid_from: priorDay, valid_to: laterDay }] },
    new RegExp(`item ${firstTarget.id}\\b`));
  assert.deepEqual(db.rows('context_item'), before);
  assert.equal(db.find('context_item', { id: id(openProfile) })?.valid_to, null);

  const changes = db.rows('change_log').length;
  const edited = await call(client, 'set_context', { items: [{ ...target('protein', 25), id: next.id }] });
  assert.deepEqual(list(edited, 'closed'), []);
  assert.equal(first(edited, 'items').valid_to, null);
  assert.equal(db.rows('change_log').length, changes + 1);

  const end = '2000-03-05';
  await set({ id: next.id, valid_to: end });
  await refuse(client, 'set_context', { items: [{ ...target('protein', 99), valid_from: laterDay }] },
    new RegExp(`item ${next.id}\\b`));
  const atEnd = await set({ ...target('protein', 42), valid_from: end });
  await call(client, 'amend', { changes: [{ type: 'context', id: next.id, delete: true }] });
  const embedded = await set({ ...target('protein', 51), valid_from: laterDay, valid_to: end });
  await refuse(client, 'amend', { changes: [{ type: 'context', id: next.id, restore: true }] },
    new RegExp(`item ${embedded.id}\\b`));
  const valid = list(await call(client, 'overview', { as_of_day: end }), 'context');
  assert.equal(valid.filter(row => row.kind === 'target')[0]?.id, atEnd.id);
});

test('context compares profile keys without replacing unpaired surrogates', async t => {
  const { client } = await setup(t);
  const profile = (key: string, valid_from: string, valid_to?: string) =>
    ({ kind: 'profile', body: { key, value: key }, valid_from, valid_to });
  const firstItem = profile('x\ufffdy', priorDay);
  const secondItem = profile('x\ud800y', day, laterDay);
  const other = first(await call(client, 'set_context', { items: [firstItem] }), 'items');
  const distinct = first(await call(client, 'set_context', { items: [secondItem] }), 'items');
  const active = list(await call(client, 'overview', { as_of_day: day }), 'context');
  assert.ok(active.some(row => row.id === other.id));
  assert.deepEqual(active.find(row => row.id === distinct.id)?.body, secondItem.body);
  await refuse(client, 'set_context', { items: [secondItem] }, new RegExp(`item ${distinct.id}\\b`));

  const opened = await call(client, 'set_context', { items: [profile(secondItem.body.key, laterDay)] });
  assert.deepEqual(list(opened, 'closed'), []);
  const replacement = await call(client, 'set_context', { items: [profile(secondItem.body.key, '2000-03-05')] });
  assert.deepEqual(list(replacement, 'closed').map(id), [id(first(opened, 'items'))]);
});

test('set_context explicitly reopens an ended item after deleting a mistaken successor', async t => {
  const { client } = await setup(t);
  const set = async (data: ObjectRow) => first(await call(client, 'set_context', { items: [data] }), 'items');
  const previous = await set({ ...target('protein', 10), valid_from: priorDay });
  const mistake = await set({ ...target('protein', 99), valid_from: day });
  await refuse(client, 'set_context', { items: [{ id: previous.id, valid_to: null }] }, new RegExp(`item ${mistake.id}\\b`));
  await refuse(client, 'set_context', { items: [{ ...target('protein', 12), id: previous.id, valid_to: null }] },
    new RegExp(`item ${mistake.id}\\b`));
  await call(client, 'amend', { changes: [{ type: 'context', id: mistake.id, delete: true }] });
  const reopened = await set({ id: previous.id, valid_to: null });
  assert.deepEqual([reopened.id, reopened.valid_to, reopened.body], [previous.id, null, previous.body]);
  const history = await call(client, 'get_records', { types: ['context'], kinds: ['target'], from_day: day });
  assert.deepEqual(list(history, 'records').map(id), [id(previous)]);
});

test('get_records refuses unknown and inapplicable kinds and filters mixed record types', async t => {
  const { client } = await setup(t);
  await call(client, 'set_context', { items: [{ kind: 'note', body: { text: 'Synthetic note' } }, target('protein', 10)] });
  await call(client, 'record', { events: [{ kind: 'sauna', start: `${day}T18:00:00Z`, basis: 'self_report' }] });
  const read = (types: string[], kinds: string[]) => call(client, 'get_records', { types, kinds });
  for (const [types, kinds] of [
    [['context'], ['sleep']], [['event'], ['target']], [['food'], ['meal']],
    [['intake'], ['sleep']], [['context', 'event'], ['sauna', 'unknown-fixture']],
  ] as const) {
    await refuse(client, 'get_records', { types, kinds }, new RegExp(kinds.at(-1)!));
  }
  const eventOnly = await read(['event', 'context'], ['sauna']);
  const contextOnly = await read(['event', 'context'], ['target']);
  const both = await read(['event', 'context'], ['sauna', 'target']);
  assert.deepEqual(list(eventOnly, 'records').map(row => row.type), ['event']);
  assert.deepEqual(list(contextOnly, 'records').map(row => [row.type, row.kind]), [['context', 'target']]);
  assert.deepEqual(list(both, 'records').map(row => row.type).sort(), ['context', 'event']);
  assert.ok(list(both, 'records').some(row => row.kind === 'target'));
  const unfiltered = await call(client, 'get_records', { types: ['context'] });
  assert.equal(list(unfiltered, 'records').length, 3);
  assert.deepEqual(await read(['context'], []), unfiltered);
});
