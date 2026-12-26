import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { HealthHub } from '../src/core.ts';
import { openServiceDatabase } from '../src/db.ts';
import { ingest } from '../src/ingest.ts';
import type { FoodInput } from '../src/input.ts';

const day = '2000-03-02';
const next = '2000-03-03';
const now = new Date('2000-03-04T15:00:00Z');
const object = z.record(z.string(), z.unknown());
type JsonObject = z.infer<typeof object>;

function list(parent: JsonObject, key: string): JsonObject[] {
  return z.array(object).parse(parent[key]);
}

function first(parent: JsonObject, key: string): JsonObject {
  const [row] = list(parent, key);
  assert.ok(row, `Missing first result in ${key}`);
  return row;
}

function id(row: JsonObject): number {
  return z.int().positive().parse(row.id);
}

function nutrient(row: JsonObject, key: string) {
  return object.parse(row.nutrients)[key];
}

function total(amount: number, by_basis: Record<string, number>, complete = true, unit = 'g') {
  return { amount, unit, by_basis, complete };
}

function vector(amount: number, by_basis: Record<string, number>, incomplete = false, unit = 'g') {
  return { amount, unit, by_basis, incomplete };
}

function item(name: string, protein: number): Extract<FoodInput, { kind: 'item' }> {
  return { kind: 'item', name, basis: 'label', per: { amount: 100, unit: 'g' },
    nutrients: { protein: { value: protein, unit: 'g' } } };
}

function cli(home: string, args: string[], cwd = process.cwd()): string {
  const result = spawnSync(process.execPath, ['src/hh.ts', ...args], {
    cwd, env: { ...process.env, HEALTH_HUB_HOME: home }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-nutrition-'));
  const home = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home };
}

function useHome(home: string) {
  const previous = process.env.HEALTH_HUB_HOME;
  process.env.HEALTH_HUB_HOME = home;
  try {
    return openServiceDatabase();
  } finally {
    if (previous === undefined) delete process.env.HEALTH_HUB_HOME;
    else process.env.HEALTH_HUB_HOME = previous;
  }
}

function setup(t: TestContext) {
  const { root, home } = scratch(t);
  cli(home, ['init', '--time-zone', 'Etc/UTC']);
  const db = useHome(home);
  // The usual-meal checks use a fixed clock. Seed its zone before those dates.
  db.atomic(() => {
    const zone = db.find('context_item', { kind: 'profile' });
    assert.ok(zone);
    db.update('context_item', id(zone), { valid_from: '1999-01-01' });
  });
  t.after(() => db.close());
  return { root, home, db, hub: new HealthHub(db, () => now) };
}

async function stdio(home: string, t: TestContext, cwd = process.cwd(), fixedClock?: Date) {
  const client = new Client({ name: 'health-hub-nutrition-test', version: '1.0.0' });
  const preload = fixedClock ? ['--import', `data:text/javascript,${encodeURIComponent(`
const NativeDate = Date;
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [${fixedClock.getTime()}])); }
  static now() { return ${fixedClock.getTime()}; }
};
`)}`] : [];
  const transport = new StdioClientTransport({ command: process.execPath, cwd,
    args: [...preload, 'src/server.ts'],
    env: { HEALTH_HUB_HOME: home, TZ: 'Asia/Tokyo' } });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: JsonObject) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError ?? false, false, JSON.stringify(response));
  const data = object.parse(response.structuredContent);
  const content = z.array(z.object({ type: z.literal('text'), text: z.string() })).parse(response.content);
  assert.deepEqual(JSON.parse(z.string().parse(content[0]?.text)), data);
  return data;
}

function save(hub: HealthHub, food: FoodInput): number {
  return id(first(hub.saveFood({ foods: [food] }), 'foods'));
}

function meal(hub: HealthHub, food_id: number, amount = 100, unit = 'g', date = day) {
  return first(hub.logIntake({ meals: [{ day: date, slot: 'lunch', items: [{ food_id, amount, unit }] }] }), 'meals');
}

test('Exchange A finds four foods and logs the meal and day in two stdio calls', async t => {
  const { home, hub } = setup(t);
  const names = ['Synthetic Grain', 'Synthetic Pulse', 'Synthetic Tofu', 'Synthetic Sauce'];
  const foods = list(hub.saveFood({ foods: [
    item(names[0] ?? '', 4), item(names[1] ?? '', 10),
    { ...item(names[2] ?? '', 12), aliases: ['Tofu Portion'], servings: [{ name: 'pack', amount: 300 }] },
    { ...item(names[3] ?? '', 10), per: { amount: 100, unit: 'ml' }, servings: [{ name: 'tbsp', amount: 20 }] },
  ] }), 'foods');
  const before = meal(hub, id(foods[0] ?? {}), 25);
  const client = await stdio(home, t);
  const found = await call(client, 'find_foods', { queries: [names[0], names[1], 'TOFU PORTION', names[3]] });
  const hits = list(found, 'queries').map(query => first(query, 'foods'));
  assert.deepEqual(hits.map(id), foods.map(id));
  assert.deepEqual(object.parse(hits[2]?.servings), { count: 1, items: [{ name: 'pack', amount: 300 }], truncated: false });
  assert.deepEqual(nutrient(hits[0] ?? {}, 'protein'), vector(4, { label: 4 }));
  const units = ['g', 'g', 'pack', 'tbsp'];
  const amounts = [150, 200, 0.5, 1];
  const logged = await call(client, 'log_intake', { meals: [{ at: '2000-03-02T19:20:00Z', slot: 'dinner',
    items: hits.map((hit, i) => ({ food_id: id(hit), amount: amounts[i], unit: units[i] })) }], request_key: 'synthetic-exchange-a' });
  const current = first(logged, 'meals');
  const date = first(logged, 'days');
  assert.notEqual(current.meal_id, before.meal_id);
  assert.equal(current.day, day);
  assert.equal(date.day, day);
  const lines = list(current, 'items');
  assert.deepEqual(lines.map(line => [line.food_id, line.amount, line.unit, line.grams, line.meal_event_id, line.day]),
    hits.map((hit, i) => [id(hit), amounts[i], units[i], [150, 200, 150, null][i], current.meal_id, day]));
  assert.equal(new Set(lines.map(id)).size, 4);
  assert.deepEqual(nutrient(current, 'protein'), total(46, { label: 46 }));
  assert.deepEqual(nutrient(date, 'protein'), total(47, { label: 47 }));
});

test('usual breakfast ranks food sets over 60 logical days and copies the chosen meal in two stdio calls', async t => {
  const { home, hub } = setup(t);
  const grain = save(hub, item('Synthetic grain', 12));
  const bean = save(hub, item('Synthetic bean', 20));
  const seed = (date: string, slot: string, ids: number[]) => first(hub.logIntake({ meals: [{ day: date, slot,
    items: ids.map(food_id => ({ food_id, amount: 50, unit: 'g' })) }] }), 'meals');
  seed('1999-12-31', 'breakfast', [grain, bean]);
  seed('2000-01-05', 'breakfast', [grain, bean]);
  seed('2000-03-01', 'breakfast', [bean, grain]);
  const latest = seed(day, 'breakfast', [grain, bean]);
  seed('2000-03-03', 'breakfast', [grain]);
  seed('2000-03-02', 'dinner', [grain, bean]);
  const client = await stdio(home, t, process.cwd(), now);
  const found = await call(client, 'find_foods', { mode: 'usual', slot: 'breakfast' });
  assert.equal(list(found, 'meals').length, 1);
  const usual = first(found, 'meals');
  assert.equal(usual.meal_id, latest.meal_id);
  assert.equal(usual.count, 3);
  assert.equal(usual.day, day);
  assert.deepEqual(list(object.parse(usual.items), 'items').map(row => row.food_id), [grain, bean]);
  const response = await call(client, 'log_intake', { meals: [{ copy_from_meal_id: usual.meal_id, at: 'now' }] });
  const copied = first(response, 'meals');
  assert.notEqual(copied.meal_id, latest.meal_id);
  assert.equal(copied.day, '2000-03-04');
  assert.deepEqual(list(copied, 'items').map(row => [row.food_id, row.amount, row.unit, row.meal_event_id]),
    [[grain, 50, 'g', copied.meal_id], [bean, 50, 'g', copied.meal_id]]);
  assert.deepEqual(nutrient(copied, 'protein'), total(16, { label: 16 }));
  assert.deepEqual(nutrient(first(response, 'days'), 'protein'), total(16, { label: 16 }));
  const persisted = first(hub.getRecords({ types: ['event'], ids: [copied.meal_id] }), 'records');
  assert.deepEqual(persisted.attributes, { slot: 'breakfast' });
});

test('nested recipe with missing fibre preserves known amounts and marks the basis split incomplete', t => {
  const { hub, db } = setup(t);
  const labelled = save(hub, { ...item('Label ingredient', 10),
    nutrients: { fibre: { value: 4, unit: 'g' }, protein: { value: 10, unit: 'g' } } });
  const estimated = save(hub, { ...item('Estimated ingredient', 18),
    nutrients: { fibre: { value: 2000, unit: 'mg', basis: 'estimate' }, protein: { value: 18, unit: 'g', basis: 'estimate' } } });
  const lacking = save(hub, item('Unknown fibre ingredient', 3));
  const inner = save(hub, { kind: 'recipe', name: 'Inner mix', basis: 'computed',
    yield: { grams: 100, servings: 4 }, ingredients: [
      { food_id: labelled, amount: 50, unit: 'g' }, { food_id: estimated, amount: 50, unit: 'g' },
    ] });
  const outer = save(hub, { kind: 'recipe', name: 'Outer mix', basis: 'computed', yield: { grams: 200, servings: 2 },
    ingredients: [{ food_id: inner, amount: 2, unit: 'serving' }, { food_id: lacking, amount: 100, unit: 'g' }] });
  const food = first(hub.getRecords({ types: ['food'], ids: [outer] }), 'records');
  assert.deepEqual(nutrient(food, 'fibre'), vector(1.5, { label: 1, estimate: 0.5 }, true));
  assert.deepEqual(nutrient(food, 'protein'), vector(10, { label: 5.5, estimate: 4.5 }));
  assert.equal(db.rows('food_nutrient', { food_id: outer }).length, 0);
  const logged = meal(hub, outer, 1, 'serving');
  const row = first(logged, 'items');
  assert.equal(row.grams, 100);
  assert.deepEqual(nutrient(row, 'fibre'), vector(0.75, { label: 0.5, estimate: 0.25 }, true));
  assert.deepEqual(nutrient(logged, 'fibre'), total(0.75, { label: 0.5, estimate: 0.25 }, false));
  assert.deepEqual(nutrient(logged, 'protein'), total(5, { label: 2.75, estimate: 2.25 }));
  assert.deepEqual(nutrient(first(hub.getRecords({ types: ['intake'], ids: [id(row)] }), 'days'), 'fibre'),
    total(0.75, { label: 0.5, estimate: 0.25 }, false));
  assert.equal(db.rows('intake_nutrient_gap', { intake_id: id(row) }).length, 1);
});

test('editing a food changes later logs while past quantities, nutrients and provenance stay frozen', t => {
  const { hub } = setup(t);
  const food = { ...item('Original portion', 8), servings: [{ name: 'scoop', amount: 50 }] };
  const foodId = save(hub, food);
  const old = first(meal(hub, foodId, 2, 'scoop'), 'items');
  save(hub, { ...food, id: foodId, name: 'Revised portion', basis: 'estimate',
    servings: [{ name: 'scoop', amount: 75 }], nutrients: { protein: { value: 16, unit: 'g' } } });
  const current = first(meal(hub, foodId, 2, 'scoop', next), 'items');
  assert.deepEqual([current.food_name, current.grams, current.basis, current.amount, current.unit],
    ['Revised portion', 150, 'estimate', 2, 'scoop']);
  assert.deepEqual(nutrient(current, 'protein'), vector(24, { estimate: 24 }));
  const persisted = first(hub.getRecords({ types: ['intake'], ids: [id(old)] }), 'records');
  assert.deepEqual([persisted.id, persisted.food_name, persisted.grams, persisted.basis, persisted.day, persisted.food_id],
    [id(old), 'Original portion', 100, 'label', day, foodId]);
  assert.deepEqual(nutrient(persisted, 'protein'), vector(8, { label: 8 }));
});

test('MCP previews and applies a food backfill with an idempotent receipt', async t => {
  const { home, hub, db } = setup(t);
  const food = item('Synthetic granola', 10);
  const foodId = save(hub, food);
  const logged = first(meal(hub, foodId, 50), 'items');
  save(hub, { ...item(food.name, 12), id: foodId,
    nutrients: { protein: { value: 12, unit: 'g' }, fiber: { value: 8, unit: 'g', basis: 'estimate' } } });
  const client = await stdio(home, t, process.cwd(), now);
  const args = { changes: [{ type: 'food', id: foodId, backfill: { nutrients: ['protein', 'fiber'] } }],
    request_key: 'backfill-receipt' };
  const preview = await call(client, 'amend', { ...args, dry_run: true });
  assert.equal(preview.dry_run, true);
  assert.deepEqual(first(preview, 'changes'), {
    type: 'food', id: foodId, backfill: {
      nutrients: ['protein', 'fibre'], from_day: null, to_day: null,
      changed: 1, unchanged: 0, days: 1, first_day: day, last_day: day, ids: [id(logged)], ids_truncated: false,
      totals: {
        fibre: { unit: 'g', before: null, after: 4, added: 1, replaced: 0, removed: 0, basis_changed: 0, gaps_changed: 0, days: 1 },
        protein: { unit: 'g', before: 5, after: 6, added: 0, replaced: 1, removed: 0, basis_changed: 0, gaps_changed: 0, days: 1 },
      },
      totals_truncated: false, skipped: { no_amount: 0, units: [], units_truncated: false },
    },
  });
  assert.equal(db.find('request_key', { key: args.request_key }), undefined);
  assert.deepEqual(db.rows('change_log', { request_key: args.request_key }), []);
  assert.deepEqual(nutrient(first(hub.getRecords({ types: ['intake'] }), 'records'), 'protein'), vector(5, { label: 5 }));
  const committed = await call(client, 'amend', args);
  assert.deepEqual(committed, { ...preview, dry_run: false });
  assert.deepEqual(await call(client, 'amend', args), committed);
  const totals = first(hub.getRecords({ types: ['intake'], from_day: day, to_day: day }), 'days');
  assert.deepEqual(nutrient(totals, 'protein'), total(6, { label: 6 }));
  assert.deepEqual(nutrient(totals, 'fibre'), total(4, { estimate: 4 }));
  const repeated = object.parse(first(await call(client, 'amend', { changes: args.changes }), 'changes').backfill);
  assert.equal(repeated.changed, 0);
  assert.equal(repeated.unchanged, 1);
  assert.equal(db.rows('change_log', { tbl: 'intake', row_id: id(logged) }).length, 2);
  const guide = await call(client, 'guide', { topic: 'Correcting, deleting, undoing' });
  assert.match(z.string().parse(guide.text), /Backfilling past lines/);
  assert.ok(Buffer.byteLength(JSON.stringify(guide)) <= 8 * 1024);
});

function backfill(hub: HealthHub, foodId: number, options: JsonObject) {
  return object.parse(first(hub.amend({ changes: [{ type: 'food', id: foodId, backfill: options }] }), 'changes').backfill);
}

test('MCP backfill scales named nutrients by the logged weight after a serving changes', async t => {
  const { home, hub } = setup(t);
  const food = { ...item('Synthetic scooped food', 80), servings: [{ name: 'scoop', amount: 25 }] };
  const foodId = save(hub, food);
  const line = id(first(meal(hub, foodId, 2, 'scoop'), 'items'));
  save(hub, { ...food, id: foodId, servings: [{ name: 'scoop', amount: 30 }, { name: 'g', amount: 2 }],
    nutrients: { ...object.parse(food.nutrients), fibre: { value: 10, unit: 'g', basis: 'estimate' } } });
  const client = await stdio(home, t, process.cwd(), now);
  const changes = [{ type: 'food', id: foodId, backfill: { nutrients: ['fibre'] } }];
  const preview = await call(client, 'amend', { changes, dry_run: true });
  const summary = object.parse(first(preview, 'changes').backfill);
  assert.equal(object.parse(object.parse(summary.totals).fibre).after, 5);
  await call(client, 'amend', { changes });
  const oldLine = first(await call(client, 'get_records', { types: ['intake'], ids: [line] }), 'records');
  assert.deepEqual([oldLine.amount, oldLine.unit, oldLine.grams], [2, 'scoop', 50]);
  assert.deepEqual(nutrient(oldLine, 'protein'), vector(40, { label: 40 }));
  assert.deepEqual(nutrient(oldLine, 'fibre'), vector(5, { estimate: 5 }));
  save(hub, { ...item(food.name, 100), id: foodId, per: { amount: 1, unit: 'serving' },
    servings: [{ name: 'scoop', amount: 1 }] });
  const skipped = backfill(hub, foodId, { nutrients: ['protein'] });
  assert.equal(skipped.changed, 0);
  assert.deepEqual(skipped.skipped, { no_amount: 0, units: [{ unit: 'scoop', lines: 1 }], units_truncated: false });
});

test('backfill counts changes on each nutrient even when the historical sums are equal', t => {
  const { hub } = setup(t);
  const name = 'Synthetic varying mix';
  const foodId = save(hub, { ...item(name, 10), nutrients: {
    protein: { value: 10, unit: 'g' }, fat: { value: 3, unit: 'g' }, fibre: { value: 0, unit: 'g' },
  } });
  const log = (date: string, protein: number, basis: 'label' | 'imported', fat?: number) =>
    hub.logIntake({ meals: [{ day: date, slot: 'lunch', items: [{ name, basis: 'label', amount: 100, unit: 'g',
      nutrients: { protein: { value: protein, unit: 'g', basis },
        ...(fat === undefined ? {} : { fat: { value: fat, unit: 'g' } }) } }] }] });
  log(day, 5, 'label');
  log(next, 15, 'label', 6);
  log('2000-03-04', 10, 'imported', 3);
  const summary = backfill(hub, foodId, { nutrients: ['protein', 'fat', 'fibre'] });
  assert.equal(summary.days, 3);
  assert.deepEqual(summary.totals, {
    protein: { unit: 'g', before: 30, after: 30, added: 0, replaced: 2, removed: 0, basis_changed: 1, gaps_changed: 0, days: 3 },
    fat: { unit: 'g', before: 9, after: 9, added: 1, replaced: 1, removed: 0, basis_changed: 0, gaps_changed: 0,
      days: 2, before_incomplete: true },
    fibre: { unit: 'g', before: null, after: 0, added: 3, replaced: 0, removed: 0, basis_changed: 0, gaps_changed: 0, days: 3 },
  });
});

test('selected backfill reaches linked and normalized name or alias matches within the inclusive logical days', t => {
  const { hub, db } = setup(t);
  const name = 'Synthetic mix';
  const foodId = save(hub, { ...item(name, 12), aliases: ['Original mix'], nutrients: {
    protein: { value: 12, unit: 'g' }, fibre: { value: 8, unit: 'g', basis: 'estimate' },
    fat: { value: 11, unit: 'g' },
  } });
  const sameNameId = save(hub, item(name, 20));
  const adHoc = (foodName: string) => ({ name: foodName, amount: 50, unit: 'g', basis: 'imported', nutrients: {
    protein: { value: 5, unit: 'g' }, fat: { value: 2, unit: 'g' },
  } });
  const logged = list(hub.logIntake({ meals: [
    { day: '2000-03-01', slot: 'snack', items: [adHoc(name)] },
    { at: '2000-03-03T01:00:00Z', slot: 'snack', items: [
      { food_id: foodId, amount: 50, unit: 'g' }, adHoc(' ＳＹＮＴＨＥＴＩＣ    ｍｉｘ '), adHoc('Different Mix'),
      { food_id: sameNameId, amount: 50, unit: 'g' }, adHoc(name),
    ] },
    { at: '2000-03-04T01:00:00Z', slot: 'snack', items: [adHoc('original  MIX')] },
    { day: next, slot: 'lunch', items: [adHoc(name)] },
    { day: '2000-03-04', slot: 'lunch', items: [adHoc(name)] },
  ] }), 'meals');
  const [linked, same, different, otherFood, deleted] = list(logged[1]!, 'items');
  const alias = first(logged[2]!, 'items');
  const deletedMealLine = first(logged[3]!, 'items');
  assert.ok(linked && same && different && otherFood && deleted);
  hub.amend({ changes: [
    { type: 'intake', id: id(deleted), delete: true },
    { type: 'event', id: logged[3]!.meal_id, delete: true },
    { type: 'intake', id: id(linked), set: { nutrients: {
      protein: { value: 5, unit: 'g', basis: 'label' }, fat: { value: 3, unit: 'g' },
    } } },
  ] });
  const previous = db.rows('intake');
  const summary = backfill(hub, foodId, { nutrients: ['protein', 'Dietary fibre'], from_day: day, to_day: next });
  assert.deepEqual([summary.changed, summary.ids, summary.days, summary.first_day, summary.last_day],
    [3, [id(linked), id(same), id(alias)], 2, day, next]);
  assert.deepEqual(summary.totals, {
    fibre: { unit: 'g', before: null, after: 12, added: 3, replaced: 0, removed: 0, basis_changed: 0, gaps_changed: 0, days: 2 },
    protein: { unit: 'g', before: 15, after: 18, added: 0, replaced: 3, removed: 0, basis_changed: 0, gaps_changed: 0, days: 2 },
  });
  const records = hub.getRecords({ types: ['intake'], ids: [id(linked), id(same), id(alias)] });
  for (const row of list(records, 'records')) {
    assert.deepEqual(nutrient(row, 'protein'), vector(6, { label: 6 }));
    assert.deepEqual(nutrient(row, 'fibre'), vector(4, { estimate: 4 }));
    const fat: number = row.id === linked.id ? 3 : 2;
    assert.deepEqual(nutrient(row, 'fat'), vector(fat, { [row.id === linked.id ? 'label' : 'imported']: fat }));
  }
  const sameSaved = db.find('intake', { id: id(same) });
  assert.deepEqual([sameSaved?.food_id, sameSaved?.food_name, sameSaved?.amount, sameSaved?.unit, sameSaved?.basis, sameSaved?.grams],
    [null, same.food_name, 50, 'g', 'imported', 50]);
  const omitted = [first(logged[0]!, 'items'), different, otherFood, deleted, deletedMealLine, first(logged[4]!, 'items')];
  for (const row of omitted) {
    const rowId = id(row);
    assert.deepEqual(db.find('intake', { id: rowId }), previous.find(before => before.id === rowId));
    const fibreId = db.find('metric', { key: 'fibre' })?.id;
    assert.equal(db.find('intake_nutrient', { intake_id: rowId, metric_id: fibreId ?? null }), undefined);
  }
});

test('backfill resolves logged units when no weight is stored and skips lines without a usable quantity', t => {
  const { hub, db } = setup(t);
  const name = 'Synthetic flakes';
  const food = { ...item(name, 10), servings: [{ name: 'scoop', amount: 25 }] };
  const foodId = save(hub, food);
  const servingId = save(hub, { ...item('Synthetic stick', 3), per: { amount: 1, unit: 'serving' } });
  const logged = first(hub.logIntake({ meals: [{ day, slot: 'lunch', items: [
    { food_id: foodId, amount: 2, unit: 'SCOOP' },
    { food_id: foodId, amount: 0.1, unit: 'kg' },
    { food_id: foodId, amount: 1, unit: 'oz' },
    { name, amount: 1, unit: 'ml', basis: 'imported', nutrients: {} },
    { name, unit: 'scoop', basis: 'imported', nutrients: {} },
    { name, amount: 100, basis: 'imported', nutrients: {} },
    { food_id: servingId, amount: 2, unit: 'serving' },
    { name, unit: 'unresolved', basis: 'imported', nutrients: {} },
    { name, amount: 2, unit: 'scoop', basis: 'imported', nutrients: {} },
  ] }] }), 'meals');
  const [scoop, kg, oz, ml, missing, noUnit, serving, weighted, unweighed] = list(logged, 'items');
  assert.ok(scoop && kg && oz && ml && missing && noUnit && serving && weighted && unweighed);
  db.atomic(() => db.update('intake', id(weighted), { grams: 100 }));
  const skippedRows = [ml, missing, noUnit].map(row => db.find('intake', { id: id(row) }));
  save(hub, { ...food, id: foodId, nutrients: { protein: { value: 20, unit: 'g' } } });
  const result = backfill(hub, foodId, { nutrients: ['protein'] });
  assert.deepEqual(result.ids, [id(scoop), id(kg), id(oz), id(weighted), id(unweighed)]);
  assert.deepEqual(result.skipped, { no_amount: 1, units: [{ unit: 'ml', lines: 1 }, { unit: null, lines: 1 }],
    units_truncated: false });
  assert.deepEqual([ml, missing, noUnit].map(row => db.find('intake', { id: id(row) })), skippedRows);
  assert.deepEqual([ml, missing, noUnit].map(row => db.rows('intake_nutrient', { intake_id: id(row) })), [[], [], []]);
  const expected = [[id(scoop), 10], [id(kg), 20], [id(oz), 5.669904625], [id(weighted), 20], [id(unweighed), 10]] as const;
  for (const [lineId, amount] of expected) {
    const row = first(hub.getRecords({ types: ['intake'], ids: [lineId] }), 'records');
    assert.ok(Math.abs(z.number().parse(object.parse(nutrient(row, 'protein')).amount) - amount) < 1e-10);
  }
  save(hub, { ...item('Synthetic stick', 5), id: servingId, per: { amount: 1, unit: 'serving' } });
  assert.deepEqual(backfill(hub, servingId, { nutrients: ['protein'] }).ids, [id(serving)]);
  assert.deepEqual(nutrient(first(hub.getRecords({ types: ['intake'], ids: [id(serving)] }), 'records'), 'protein'),
    vector(10, { label: 10 }));
});

test('backfill validates the food, nutrient selection and range and rolls back a partial batch', t => {
  const { hub, db } = setup(t);
  const foodId = save(hub, item('Synthetic refusal', 12));
  const lineId = id(first(meal(hub, foodId), 'items'));
  save(hub, { ...item('Synthetic refusal', 14), id: foodId });
  const valid = { type: 'food', id: foodId, backfill: { nutrients: ['protein'] } };
  const before = db.rows('intake_nutrient', { intake_id: lineId });
  const history = db.rows('change_log');
  for (const duplicate of ['protein', 'dietary protein']) {
    assert.throws(() => hub.amend({ changes: [valid, { ...valid, backfill: { nutrients: ['protein', duplicate] } }] }),
      /Nutrient protein was supplied more than once/);
    assert.deepEqual(db.rows('change_log'), history);
  }
  for (const invalid of [
    { ...valid, backfill: {} },
    { ...valid, backfill: { nutrients: [] } },
    { ...valid, backfill: { nutrients: ['protein'], replace_with_food_id: 999 } },
    { ...valid, backfill: { replace_with_food_id: foodId } },
    { ...valid, backfill: { replace_with_food_id: 999 } },
    { ...valid, id: 999 },
    { ...valid, set: { archived: true } },
    { ...valid, backfill: { nutrients: ['protein', 'fibre'] } },
    { ...valid, backfill: { nutrients: ['nonexistent nutrient'] } },
    { ...valid, backfill: { nutrients: ['protein'], from_day: next, to_day: day } },
  ]) {
    assert.throws(() => hub.amend({ changes: [valid, invalid] }), JSON.stringify(invalid));
    assert.deepEqual(db.rows('intake_nutrient', { intake_id: lineId }), before);
    assert.deepEqual(db.rows('change_log'), history);
  }
});

test('recipe backfill preserves contributing bases and replaces old gaps as the recipe changes', t => {
  const { hub, db } = setup(t);
  const a = save(hub, item('Synthetic first ingredient', 10));
  const b = save(hub, { ...item('Synthetic second ingredient', 0), nutrients: {} });
  const recipe = save(hub, { kind: 'recipe', name: 'Synthetic recipe with a gap', basis: 'computed',
    ingredients: [{ food_id: a, amount: 100, unit: 'g' }, { food_id: b, amount: 100, unit: 'g' }], yield: { servings: 2 } });
  const line = id(first(meal(hub, recipe, 1, 'serving'), 'items'));
  hub.amend({ changes: [{ type: 'intake', id: line, set: { nutrients: { protein: { value: 5, unit: 'g', basis: 'label' } } } }] });
  const read = () => hub.getRecords({ types: ['intake'], ids: [line] });
  const gap = backfill(hub, recipe, { nutrients: ['protein'] });
  assert.deepEqual(gap.ids, [line]);
  assert.deepEqual(object.parse(gap.totals).protein, {
    unit: 'g', before: 5, after: 5, added: 0, replaced: 0, removed: 0, basis_changed: 0, gaps_changed: 1, days: 1,
    after_incomplete: true,
  });
  assert.deepEqual(nutrient(first(read(), 'records'), 'protein'), vector(5, { label: 5 }, true));
  assert.deepEqual(nutrient(first(read(), 'days'), 'protein'), total(5, { label: 5 }, false));
  save(hub, { ...item('Synthetic second ingredient', 6), id: b, basis: 'estimate' });
  assert.deepEqual(backfill(hub, recipe, { nutrients: ['protein'] }).ids, [line]);
  assert.deepEqual(db.rows('intake_nutrient_gap', { intake_id: line }), []);
  assert.deepEqual(nutrient(first(read(), 'days'), 'protein'), total(8, { label: 5, estimate: 3 }));
  const updates = db.rows('change_log', { tbl: 'intake', row_id: line, op: 'update' });
  assert.equal(list(object.parse(JSON.parse(z.string().parse(updates.at(-1)?.before))), 'gaps').length, 1);
});

test('recipe backfill preserves the logged weight when the batch serves a different number', t => {
  const { hub } = setup(t);
  const foodId = save(hub, item('Synthetic weighed ingredient', 10));
  const recipe: FoodInput = { kind: 'recipe', name: 'Synthetic weighed batch', basis: 'computed',
    ingredients: [{ food_id: foodId, amount: 100, unit: 'g' }], yield: { servings: 2, grams: 100 } };
  const recipeId = save(hub, recipe);
  const line = id(first(meal(hub, recipeId, 1, 'serving'), 'items'));
  save(hub, { ...recipe, id: recipeId, yield: { servings: 4, grams: 100 } });
  save(hub, { ...item('Synthetic weighed ingredient', 12), id: foodId });
  assert.deepEqual(backfill(hub, recipeId, { nutrients: ['protein'] }).ids, [line]);
  const saved = first(hub.getRecords({ types: ['intake'], ids: [line] }), 'records');
  assert.equal(saved.grams, 50);
  assert.deepEqual(nutrient(saved, 'protein'), vector(6, { label: 6 }));
});

test('recipe backfill leaves an unchanged line untouched despite scaling roundoff', async t => {
  const { home, hub, db } = setup(t);
  const foodId = save(hub, item('Synthetic roundoff ingredient', 10));
  const recipeId = save(hub, { kind: 'recipe', name: 'Synthetic three-serving batch', basis: 'computed',
    ingredients: [{ food_id: foodId, amount: 100, unit: 'g' }], yield: { servings: 3, grams: 100 } });
  const lineId = id(first(meal(hub, recipeId, 1, 'serving'), 'items'));
  const match = { intake_id: lineId };
  const rows = db.rows('intake_nutrient', match);
  const history = db.rows('change_log', { tbl: 'intake', row_id: lineId });
  const client = await stdio(home, t, process.cwd(), now);
  const changes = [{ type: 'food', id: recipeId, backfill: { nutrients: ['protein'] } }];
  const preview = await call(client, 'amend', { changes, dry_run: true });
  const applied = await call(client, 'amend', { changes });
  assert.deepEqual(applied, { ...preview, dry_run: false });
  const summary = object.parse(first(applied, 'changes').backfill);
  assert.deepEqual([summary.changed, summary.unchanged, summary.ids, summary.totals], [0, 1, [], {}]);
  assert.deepEqual(db.rows('intake_nutrient', match), rows);
  assert.deepEqual(db.rows('change_log', { tbl: 'intake', row_id: lineId }), history);
});

test('recipe backfill counts a basis redistribution despite roundoff as basis-only', t => {
  const { hub } = setup(t);
  const ingredients = [
    { ...item('Synthetic estimate ingredient', 0.1), basis: 'estimate' as const },
    { ...item('Synthetic imported ingredient', 0.2), basis: 'imported' as const },
    item('Synthetic label ingredient', 0.6),
  ];
  const foods = ingredients.map(food => save(hub, food));
  const recipe = save(hub, { kind: 'recipe', name: 'Synthetic recipe with redistributed protein', basis: 'computed',
    ingredients: foods.map(food_id => ({ food_id, amount: 100, unit: 'g' })), yield: { servings: 1 } });
  const line = id(first(meal(hub, recipe, 1, 'serving'), 'items'));
  for (const [index, value] of [0.2, 0.6, 0.1].entries()) {
    const food = ingredients[index]!;
    save(hub, { ...food, id: foods[index], nutrients: { protein: { value, unit: 'g' } } });
  }
  const summary = backfill(hub, recipe, { nutrients: ['protein'] });
  assert.deepEqual(summary.ids, [line]);
  const protein = object.parse(object.parse(summary.totals).protein);
  assert.deepEqual([protein.replaced, protein.basis_changed, protein.days], [0, 1, 1]);
  const saved = first(hub.getRecords({ types: ['intake'], ids: [line] }), 'records');
  assert.deepEqual(object.parse(nutrient(saved, 'protein')).by_basis, { estimate: 0.2, imported: 0.6, label: 0.1 });
});

test('backfill change history keeps the full nutrient snapshot for manual corrections', t => {
  const { hub, db } = setup(t);
  const foodId = save(hub, item('Synthetic correction history', 10));
  const lineId = id(first(meal(hub, foodId, 50), 'items'));
  const initial = db.rows('intake_nutrient', { intake_id: lineId });
  save(hub, { ...item('Synthetic correction history', 12), id: foodId });
  hub.amend({ request_key: 'history-backfill', changes: [{ type: 'food', id: foodId, backfill: { nutrients: ['protein'] } }] });
  const logs = db.rows('change_log', { request_key: 'history-backfill' });
  assert.equal(logs.length, 1);
  const [log] = logs;
  assert.deepEqual([log?.tbl, log?.row_id, log?.op, log?.at], ['intake', lineId, 'update', now.toISOString()]);
  const snapshot = object.parse(JSON.parse(z.string().parse(log?.before)));
  assert.deepEqual(snapshot.nutrients, initial);
  assert.deepEqual(snapshot.gaps, []);
  const nutrients = Object.fromEntries(list(snapshot, 'nutrients').map(row => {
    const metric = db.find('metric', { id: z.number().parse(row.metric_id) });
    return [z.string().parse(metric?.key), { value: row.amount, basis: row.basis, unit: metric?.unit }];
  }));
  hub.amend({ changes: [{ type: 'intake', id: lineId, set: { nutrients } }] });
  assert.deepEqual(db.rows('intake_nutrient', { intake_id: lineId }), initial);
});

test('food replacement re-freezes only lines of the old food and archives it atomically', async t => {
  const { home, hub, db } = setup(t);
  const a = save(hub, { ...item('Synthetic custom food', 10), servings: [{ name: 'medium', amount: 50 }],
    nutrients: { protein: { value: 10, unit: 'g' }, sodium: { value: 20, unit: 'mg' } } });
  const generic = { ...item('Synthetic generic food', 14), basis: 'estimate' as const, nutrients: {
    protein: { value: 14, unit: 'g', basis: 'label' as const }, fibre: { value: 8, unit: 'g' },
  } };
  const b = save(hub, generic);
  const genericLine = id(first(meal(hub, b, 100, 'g', next), 'items'));
  const originalGeneric = db.find('intake', { id: genericLine });
  const recipe = save(hub, { kind: 'recipe', name: 'Recipe using the custom food', basis: 'computed',
    ingredients: [{ food_id: a, amount: 100, unit: 'g' }], yield: { servings: 1 } });
  const logged = first(hub.logIntake({ meals: [{ day, slot: 'snack', items: [
    { food_id: a, amount: 0.05, unit: 'kg', source_key: 'custom-snack' },
    { food_id: a, amount: 1, unit: 'medium' },
  ] }] }), 'meals');
  const [mass, portion] = list(logged, 'items');
  assert.ok(mass && portion);
  hub.amend({ changes: [{ type: 'intake', id: id(mass), set: { note: 'Synthetic original note' } }] });
  const oldMass = db.find('intake', { id: id(mass) });
  const oldPortion = db.find('intake', { id: id(portion) });
  const changes = [
    { type: 'food', id: a, backfill: { replace_with_food_id: b } },
    { type: 'food', id: a, set: { archived: true } },
  ];
  const client = await stdio(home, t, process.cwd(), now);
  const preview = first(await call(client, 'amend', { changes, dry_run: true, request_key: 'replace-food' }), 'changes');
  assert.equal(db.find('food', { id: a })?.archived_at, null);
  assert.deepEqual(db.find('intake', { id: id(mass) }), oldMass);
  assert.throws(() => hub.amend({ changes: [...changes, { type: 'food', id: 999, set: { archived: true } }] }), /No food/);
  assert.deepEqual(db.find('intake', { id: id(mass) }), oldMass);
  assert.equal(db.find('food', { id: a })?.archived_at, null);
  const commit = await call(client, 'amend', { changes, request_key: 'replace-food' });
  assert.deepEqual(first(commit, 'changes'), preview);
  const summary = object.parse(preview.backfill);
  assert.equal(summary.replace_with_food_id, b);
  assert.deepEqual(summary.ids, [id(mass)]);
  assert.deepEqual(summary.skipped, { no_amount: 0, units: [{ unit: 'medium', lines: 1 }], units_truncated: false });
  assert.deepEqual(summary.totals, {
    protein: { unit: 'g', before: 5, after: 7, added: 0, replaced: 1, removed: 0, basis_changed: 0, gaps_changed: 0, days: 1 },
    fibre: { unit: 'g', before: null, after: 4, added: 1, replaced: 0, removed: 0, basis_changed: 0, gaps_changed: 0, days: 1 },
    sodium: { unit: 'mg', before: 10, after: null, added: 0, replaced: 0, removed: 1, basis_changed: 0, gaps_changed: 0, days: 1 },
  });
  assert.deepEqual(db.rows('change_log', { request_key: 'replace-food' }).map(row => [row.tbl, row.row_id, row.at]),
    [['intake', id(mass), now.toISOString()], ['food', a, now.toISOString()]]);
  assert.deepEqual(db.find('intake', { id: id(portion) }), oldPortion);
  assert.deepEqual(db.find('intake', { id: genericLine }), originalGeneric);
  assert.deepEqual(nutrient(first(hub.getRecords({ types: ['intake'], ids: [genericLine] }), 'records'), 'protein'),
    vector(14, { label: 14 }));
  const massAfter = first(hub.getRecords({ types: ['intake'], ids: [id(mass)] }), 'records');
  assert.deepEqual([massAfter.food_id, massAfter.food_name, massAfter.grams, massAfter.basis, massAfter.amount, massAfter.unit],
    [b, generic.name, 50, 'estimate', 0.05, 'kg']);
  assert.deepEqual([massAfter.meal_event_id, massAfter.day, massAfter.note, massAfter.source_id, massAfter.source_key],
    [oldMass?.meal_event_id, day, oldMass?.note, oldMass?.source_id, oldMass?.source_key]);
  assert.equal(nutrient(massAfter, 'sodium'), undefined);
  assert.deepEqual(nutrient(massAfter, 'protein'), vector(7, { label: 7 }));
  assert.deepEqual(nutrient(massAfter, 'fibre'), vector(4, { estimate: 4 }));
  assert.equal(db.find('food', { id: a })?.archived_at, now.toISOString());
  assert.deepEqual(nutrient(first(meal(hub, recipe, 1, 'serving', next), 'items'), 'protein'), vector(10, { label: 10 }));

  save(hub, { ...generic, id: b, servings: [{ name: 'medium', amount: 90 }] });
  assert.deepEqual(backfill(hub, a, { replace_with_food_id: b }).ids, [id(portion)]);
  assert.deepEqual([db.find('intake', { id: id(portion) })?.grams, db.find('intake', { id: id(portion) })?.food_id], [90, b]);
  assert.equal(backfill(hub, a, { replace_with_food_id: b }).changed, 0);
});

test('backfill retains a local import conflict when the source sends changed nutrients', async t => {
  const { home, hub, root, db } = setup(t);
  const name = 'Synthetic imported flakes';
  const source = (value: number) => [sourceMeal('source-meal', [{ ...adHoc('source-line', value, 'imported'),
    name, amount: 100, unit: 'g' }])];
  sourceImport(home, root, source(4));
  const foodId = save(hub, item(name, 10));
  assert.equal(backfill(hub, foodId, { nutrients: ['protein'] }).changed, 1);
  const line = first(hub.getRecords({ types: ['intake'] }), 'records');
  assert.equal(line.updated_by_source, 'assistant');
  const report = sourceImport(home, root, source(5));
  assert.equal(first(report, 'conflicts').source_key, 'source-line');
  assert.deepEqual(nutrient(first(hub.getRecords({ types: ['intake'] }), 'records'), 'protein'), vector(10, { label: 10 }));
  assert.equal(db.find('intake', { id: id(line) })?.food_id, null);
});

test('backfill summarizes all 250 lines with capped ids and totals in the display unit', t => {
  const { hub } = setup(t);
  hub.define({ metrics: [{ key: 'synthetic_mineral', name: 'Synthetic mineral', description: 'Backfill test nutrient',
    category: 'nutrient', unit: 'g', display_unit: 'mg', value_type: 'number', daily_reducer: 'sum' }] });
  const food = (milligrams: number) => ({ ...item('Synthetic large batch food', 10), nutrients: {
    synthetic_mineral: { value: milligrams, unit: 'mg' },
  } });
  const foodId = save(hub, food(2));
  const logBatch = (date: string) => first(hub.logIntake({ meals: [{ day: date, slot: 'lunch',
    items: Array.from({ length: 125 }, () => ({ food_id: foodId, amount: 100, unit: 'g' })) }] }), 'meals');
  const firstDay = logBatch(day);
  logBatch(next);
  save(hub, { ...food(3), id: foodId });
  const summary = backfill(hub, foodId, { nutrients: ['synthetic_mineral'] });
  assert.deepEqual([summary.changed, summary.days, summary.first_day, summary.last_day, summary.ids_truncated],
    [250, 2, day, next, true]);
  assert.deepEqual(summary.ids, list(firstDay, 'items').slice(0, 100).map(id));
  assert.deepEqual(summary.totals, {
    synthetic_mineral: { unit: 'mg', before: 500, after: 750, added: 0, replaced: 250, removed: 0,
      basis_changed: 0, gaps_changed: 0, days: 2 },
  });
});

test('backfill totals use one canonical unit when the display unit overflows on one side', t => {
  const { hub } = setup(t);
  const metric = 'synthetic_tiny_unit';
  hub.define({ metrics: [{ key: metric, name: 'Synthetic tiny-unit nutrient', description: 'Backfill test nutrient',
    category: 'nutrient', unit: 'g', display_unit: 'tiny', value_type: 'number', daily_reducer: 'sum',
    conversions: [{ unit: 'tiny', factor: 1e-308, offset: 0 }] }] });
  const food = (value: number) => ({ ...item('Synthetic display food', 1), nutrients: { [metric]: { value, unit: 'g' } } });
  const foodId = save(hub, food(0.125));
  meal(hub, foodId);
  meal(hub, foodId, 100, 'g', next);
  save(hub, { ...food(1), id: foodId });
  const summary = backfill(hub, foodId, { nutrients: [metric] });
  assert.deepEqual(object.parse(summary.totals)[metric], {
    unit: 'g', before: 0.25, after: 2, added: 0, replaced: 2, removed: 0, basis_changed: 0, gaps_changed: 0, days: 2,
  });
});

test('replacement caps reported metrics and skipped-unit groups while applying the whole vector', t => {
  const { hub, db } = setup(t);
  const keys = Array.from({ length: 101 }, (_, index) => `synthetic_nutrient_${String(index).padStart(3, '0')}`);
  hub.define({ metrics: keys.map(key => ({ key, name: key, description: 'Synthetic test nutrient',
    category: 'nutrient', unit: 'g', value_type: 'number', daily_reducer: 'sum' })) });
  const values = (names: string[]) => Object.fromEntries(names.map(key => [key, { value: 1, unit: 'g' }]));
  const a = save(hub, { ...item('Synthetic nutrient source', 1), nutrients: values(keys.slice(0, 50)) });
  const b = save(hub, { ...item('Synthetic nutrient replacement', 1), nutrients: values(keys.slice(50)) });
  const line = first(meal(hub, a), 'items');
  hub.logIntake({ meals: [{ day, slot: 'dinner', items: Array.from({ length: 21 }, (_, index) => ({
    name: 'Synthetic nutrient source', basis: 'imported', amount: 1, unit: `portion ${index}`, nutrients: {},
  })) }] });
  const result = backfill(hub, a, { replace_with_food_id: b });
  assert.equal(result.totals_truncated, true);
  assert.equal(Object.keys(object.parse(result.totals)).length, 100);
  assert.equal(object.parse(result.skipped).units_truncated, true);
  assert.equal(list(object.parse(result.skipped), 'units').length, 20);
  assert.equal(db.rows('intake_nutrient', { intake_id: id(line) }).length, 51);
});

test('copying a meal re-freezes linked foods and scales an ad-hoc line from its frozen vector', t => {
  const { hub } = setup(t);
  const food = item('Synthetic ingredient', 10);
  const foodId = save(hub, food);
  const recipe = save(hub, { kind: 'recipe', name: 'Synthetic recipe', basis: 'computed', yield: { grams: 100 },
    ingredients: [{ food_id: foodId, amount: 100, unit: 'g' }] });
  const old = first(hub.logIntake({ meals: [{ day, slot: 'lunch', items: [
    { food_id: recipe, amount: 50, unit: 'g' },
    { name: 'Uncatalogued portion', basis: 'estimate', nutrients: { protein: { value: 3, unit: 'g' } } },
  ] }] }), 'meals');
  save(hub, { ...food, id: foodId, nutrients: { protein: { value: 14, unit: 'g' } } });
  const copied = first(hub.logIntake({ meals: [{ copy_from_meal_id: old.meal_id, day: next, scale: 2 }] }), 'meals');
  const [linked, adHoc] = list(copied, 'items');
  assert.ok(linked && adHoc);
  assert.deepEqual([linked.amount, linked.unit, linked.grams, linked.food_id, linked.day], [100, 'g', 100, recipe, next]);
  assert.deepEqual(nutrient(linked, 'protein'), vector(14, { label: 14 }));
  assert.equal(adHoc.food_id, null);
  assert.deepEqual(nutrient(adHoc, 'protein'), vector(6, { estimate: 6 }));
  assert.deepEqual(nutrient(copied, 'protein'), total(20, { label: 14, estimate: 6 }));
  const [oldLink, oldAdHoc] = list(old, 'items');
  assert.ok(oldLink && oldAdHoc);
  assert.notEqual(id(linked), id(oldLink));
  assert.notEqual(id(adHoc), id(oldAdHoc));
  const oldRead = first(hub.getRecords({ types: ['intake'], ids: [id(oldLink)] }), 'records');
  assert.deepEqual(nutrient(oldRead, 'protein'), vector(5, { label: 5 }));
});

test('archiving an ingredient hides search results but still resolves by id and works in its recipe', t => {
  const { hub } = setup(t);
  const ingredient = save(hub, item('Synthetic archived ingredient', 8));
  const recipe = save(hub, { kind: 'recipe', name: 'Baked synthetic mix', basis: 'computed', yield: { servings: 2 },
    ingredients: [{ food_id: ingredient, amount: 50, unit: 'g' }] });
  hub.amend({ changes: [{ type: 'food', id: ingredient, set: { archived: true } }] });
  assert.equal(list(first(hub.findFoods({ queries: ['synthetic archived'] }), 'queries'), 'foods').length, 0);
  assert.equal(id(first(first(hub.findFoods({ queries: ['synthetic archived'], include_archived: true }), 'queries'), 'foods')), ingredient);
  const archived = first(hub.getRecords({ types: ['food'], ids: [ingredient] }), 'records');
  assert.equal(id(archived), ingredient);
  assert.equal(archived.archived_at, now.toISOString());
  assert.deepEqual(nutrient(meal(hub, recipe, 1, 'serving'), 'protein'), total(2, { label: 2 }));
});

test('direct and indirect recipe cycles are refused and the entire write rolls back', t => {
  const { hub } = setup(t);
  const food = save(hub, item('Synthetic input', 6));
  const recipe = (name: string, food_id: number): FoodInput => ({ kind: 'recipe', name, basis: 'computed', yield: { grams: 100 },
    ingredients: [{ food_id, amount: 100, unit: 'g' }] });
  const outer = save(hub, recipe('Synthetic wrapper', food));
  const indirect = save(hub, recipe('Outer wrapper', outer));
  assert.throws(() => hub.saveFood({ foods: [{ ...recipe('Direct cycle', outer), id: outer }] }), /cycle/);
  assert.throws(() => hub.saveFood({ foods: [
    item('Rolled back with the cycle', 15), { ...recipe('Indirect cycle', indirect), id: food },
  ] }), /cycle/);
  const stored = first(hub.getRecords({ types: ['food'], ids: [food] }), 'records');
  assert.equal(stored.kind, 'item');
  assert.deepEqual(nutrient(stored, 'protein'), vector(6, { label: 6 }));
  assert.equal(list(first(hub.findFoods({ queries: ['Rolled back with the cycle'] }), 'queries'), 'foods').length, 0);
  assert.deepEqual(nutrient(meal(hub, indirect), 'protein'), total(6, { label: 6 }));
});

test('a named serving beats an existing shared unit and mass does not convert to volume', t => {
  const { hub } = setup(t);
  const food = save(hub, { ...item('Synthetic liquid', 10), per: { amount: 100, unit: 'ml' },
    servings: [{ name: 'tbsp', amount: 20 }] });
  const multiplier = first(meal(hub, food, 2, 'tbsp'), 'items');
  assert.deepEqual(nutrient(multiplier, 'protein'), vector(4, { label: 4 }));
  assert.deepEqual([multiplier.amount, multiplier.unit, multiplier.grams], [2, 'tbsp', null]);
  const other = first(meal(hub, food, 0.25, 'l', next), 'items');
  assert.deepEqual(nutrient(other, 'protein'), vector(25, { label: 25 }));
  assert.throws(() => meal(hub, food, 20, 'g'), /No conversion from g to ml/);
});

test('moving a meal after a food edit moves the intake day and keeps the old vector', t => {
  const { hub } = setup(t);
  const food = save(hub, item('Synthetic move', 16));
  const breakfast = first(hub.logIntake({ meals: [{ at: '2000-03-02T08:00:00Z', slot: 'breakfast',
    items: [{ food_id: food, amount: 100, unit: 'g' }] }] }), 'meals');
  const intake = first(breakfast, 'items');
  const staying = first(meal(hub, food, 25), 'items');
  save(hub, { ...item('Synthetic move revised', 40), id: food, basis: 'estimate' });
  const change = first(hub.amend({ changes: [{ type: 'event', id: breakfast.meal_id,
    set: { start: '2000-03-04T01:01:00Z' } }] }), 'changes');
  assert.equal(object.parse(change.after).day, next);
  const previousDay = hub.getRecords({ types: ['intake'], from_day: day, to_day: day });
  assert.deepEqual(list(previousDay, 'records').map(id), [id(staying)]);
  assert.deepEqual(nutrient(first(previousDay, 'days'), 'protein'), total(4, { label: 4 }));
  const newDay = hub.getRecords({ types: ['intake'], from_day: next, to_day: next });
  const moved = first(newDay, 'records');
  assert.deepEqual([id(moved), moved.day, moved.meal_event_id, moved.amount, moved.unit, moved.start_utc],
    [id(intake), next, breakfast.meal_id, 100, 'g', '2000-03-04T01:01:00.000Z']);
  assert.deepEqual(nutrient(first(newDay, 'days'), 'protein'), total(16, { label: 16 }));
});

test('archive fixture keeps record and query goldens after migrate and backup restore', async t => {
  const { home, root } = scratch(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const migrations = join(repo, 'migrations');
  mkdirSync(migrations);
  for (const dir of ['src', 'vocabulary']) cpSync(resolve(dir), join(repo, dir), { recursive: true });
  copyFileSync(resolve('package.json'), join(repo, 'package.json'));
  symlinkSync(resolve('node_modules'), join(repo, 'node_modules'), 'dir');
  const revisions = readdirSync('migrations').filter(name => name.endsWith('.sql')).sort();
  const [oldest] = revisions;
  assert.equal(oldest, '0001_initial.sql');
  copyFileSync(resolve('migrations', oldest), join(migrations, oldest));
  const empty = join(root, 'empty.json');
  writeFileSync(empty, '{}');
  const initialized = cli(home, ['init', '--time-zone', 'Etc/UTC', '--vocabulary', empty], repo);
  const sqlite = new DatabaseSync(initialized.replace(/^Initialized /, ''));
  try {
    sqlite.exec(readFileSync(new URL('fixtures/archive.sql', import.meta.url), 'utf8'));
  } finally {
    sqlite.close();
  }
  for (const name of revisions.slice(1)) copyFileSync(resolve('migrations', name), join(migrations, name));
  // Until the repository has a second migration, exercise the migration path with a test-only addition.
  if (revisions.length === 1) writeFileSync(join(migrations, '0002_archive_probe.sql'),
    'CREATE TABLE archive_probe (id INTEGER PRIMARY KEY) STRICT;');
  assert.equal(cli(home, ['migrate'], repo), `Applied ${Math.max(1, revisions.length - 1)} migration(s)`);
  assert.equal(cli(home, ['migrate'], repo), 'Database is up to date');

  const goldens = async () => {
    const client = await stdio(home, t, repo);
    try {
      const lab = await call(client, 'get_records', { types: ['observation'] });
      assert.deepEqual(list(lab, 'records').map(row =>
        [id(row), row.metric, row.value, row.unit, row.qualifier, row.reported_value, row.day]),
      [[7110, 'fixture_analyte', 7, 'mg', '<', '<7', '2001-03-02']]);
      const deleted = await call(client, 'get_records', { types: ['observation'], ids: [7111], include_deleted: true });
      assert.equal(first(deleted, 'records').deletion_id, 'fixture-deletion');
      const history = first(await call(client, 'get_records', { types: ['change'] }), 'records');
      assert.deepEqual([history.row_id, history.op, object.parse(history.before).value_num, object.parse(history.after).value_num],
        [7110, 'update', 5, 7]);
      const intake = await call(client, 'get_records', { types: ['intake'], from_day: '2001-03-02', to_day: '2001-03-02' });
      const visible = list(intake, 'records');
      assert.deepEqual(visible.map(row => [id(row), row.meal_event_id, row.food_id, row.food_name]),
        [[7141, 7130, null, 'Synthetic food with no fibre value'], [7140, 7130, 7120, 'Original fixture food']]);
      assert.deepEqual(nutrient(visible[1] ?? {}, 'fixture_fibre'), vector(3, { label: 2, estimate: 1 }));
      const daily = first(intake, 'days');
      assert.equal(daily.day, '2001-03-02');
      assert.deepEqual(nutrient(daily, 'fixture_fibre'), total(3, { label: 2, estimate: 1 }, false));
      const catalogue = await call(client, 'get_records', { types: ['food'], ids: [7120] });
      assert.deepEqual(nutrient(first(catalogue, 'records'), 'fixture_fibre'), vector(18, { label: 18 }));
      const query = await call(client, 'query', { from_day: '2001-03-02', to_day: '2001-03-03', bucket: 'day',
        series: [{ metric: 'fixture_analyte' }, { metric: 'fixture_fibre' }] });
      const cells = list(query, 'cells');
      assert.deepEqual(cells.map(row => [row.bucket, row.series, row.mean, row.unit, row.n_days, row.qualified_n, row.sources]), [
        ['2001-03-02', 0, 7, 'mg', 1, 1, ['assistant']], ['2001-03-02', 1, 3, 'g', 1, 0, ['assistant']],
        ['2001-03-03', 0, null, 'mg', 0, 0, []], ['2001-03-03', 1, null, 'g', 0, 0, []],
      ]);
      assert.deepEqual([cells[1]?.by_basis, cells[1]?.complete_days], [{ label: 2, estimate: 1 }, 0]);
      const supplements = await call(client, 'get_records', { types: ['context'], kinds: ['supplement'] });
      assert.deepEqual(list(supplements, 'records').map(row => [id(row), row.valid_from, row.valid_to, object.parse(row.body).amount]), [
        [7151, '2001-03-03', null, 2], [7150, '2001-03-01', '2001-03-03', 1],
      ]);
      const laterIntake = await call(client, 'get_records', { types: ['intake'], from_day: '2001-03-04', to_day: '2001-03-04' });
      assert.deepEqual(nutrient(daily, 'fixture_mineral'),
        { amount: 12, unit: 'mg', by_basis: { estimate: 4, label: 8 }, complete: false, supplements: 8 });
      assert.deepEqual(nutrient(first(laterIntake, 'days'), 'fixture_mineral'),
        { amount: 16, unit: 'mg', by_basis: { label: 16 }, complete: false, supplements: 16 });
      const mineralQuery = await call(client, 'query', { from_day: '2001-03-02', to_day: '2001-03-04', bucket: 'day',
        series: [{ metric: 'fixture_mineral' }, { metric: 'fixture_mineral', supplements: false }] });
      assert.deepEqual(list(mineralQuery, 'cells').map(row => [row.bucket, row.series, row.mean, row.complete_days, row.supplements]), [
        ['2001-03-02', 0, 12, 0, 8], ['2001-03-02', 1, 4, 0, undefined],
        ['2001-03-03', 0, null, 0, undefined], ['2001-03-03', 1, null, 0, undefined],
        ['2001-03-04', 0, 16, 0, 16], ['2001-03-04', 1, null, 0, undefined],
      ]);
      return { lab, deleted, history, intake, catalogue, query, supplements, laterIntake, mineralQuery };
    } finally {
      await client.close();
    }
  };

  const reingest = async () => {
    // Load the current core from the copy whose migration directory includes the probe.
    const file = join(repo, 'reingest.ts');
    writeFileSync(file, `
import { ingest } from './src/ingest.ts';
console.log(JSON.stringify(await ingest({ key: 'fixture-source', name: 'Synthetic archive source' }, (async function* () {
  yield { type: 'observation', source_key: 'fixture-deleted',
    data: { metric: 'fixture_analyte', at: '2001-03-02T09:00:00Z', basis: 'imported', value: 31, unit: 'mg' } };
})())));
`);
    const run = spawnSync(process.execPath, [file], { cwd: repo, env: { ...process.env, HEALTH_HUB_HOME: home }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const count = first(object.parse(JSON.parse(run.stdout)), 'counts');
    assert.deepEqual([count.record_type, count.day, count.skipped_deleted, count.stored, count.changed],
      ['observation', '2001-03-02', 1, 0, 0]);
  };

  await reingest();
  const migrated = await goldens();
  const backup = cli(home, ['backup'], repo);
  const client = await stdio(home, t, repo);
  try {
    const extra = await call(client, 'record', { observations: [
      { metric: 'fixture_analyte', at: '2001-03-03T09:00:00Z', basis: 'lab', value: 101, unit: 'mg' },
    ] });
    assert.equal(first(extra, 'observations').value, 101);
  } finally {
    await client.close();
  }
  assert.equal(cli(home, ['restore', backup], repo), `Restored ${backup}`);
  await reingest();
  assert.deepEqual(await goldens(), migrated);
});

test('append and from_intake_id share the write core and preserve an atomic preview and receipt', async t => {
  const { home } = setup(t);
  const client = await stdio(home, t);
  const firstLog = await call(client, 'log_intake', { meals: [{ day, slot: 'snack', items: [
    { name: 'Synthetic saved portion', amount: 2, unit: 'serving', save_as_food: true, basis: 'estimate',
      nutrients: { protein: { value: 8000, unit: 'mg' }, fibre: { value: 3, unit: 'g', basis: 'label' } } },
  ] }] });
  const original = first(firstLog, 'meals');
  const line = first(original, 'items');
  const food = first(await call(client, 'get_records', { types: ['food'], ids: [line.food_id] }), 'records');
  assert.equal(id(food), line.food_id);
  assert.deepEqual(food.per, { amount: 2, unit: 'serving' });
  assert.deepEqual(nutrient(food, 'protein'), vector(8, { estimate: 8 }));
  assert.deepEqual(nutrient(food, 'fibre'), vector(3, { label: 3 }));
  const request = { meals: [{ meal_id: original.meal_id, items: [{ from_intake_id: id(line), scale: 0.5 }] }], request_key: 'fixture-append' };
  const preview = await call(client, 'log_intake', { ...request, dry_run: true });
  assert.equal(list(await call(client, 'get_records', { types: ['intake'] }), 'records').length, 1);
  const committed = await call(client, 'log_intake', request);
  function withoutAudit(response: JsonObject) {
    return { ...response, dry_run: false, meals: list(response, 'meals').map(row => ({
      ...row, items: list(row, 'items').map(({ created_at, updated_at, ...line }) => line),
    })) };
  }
  assert.deepEqual(withoutAudit(preview), withoutAudit(committed));
  assert.deepEqual(await call(client, 'log_intake', request), committed);
  const result = first(committed, 'meals');
  const copied = first(result, 'items');
  assert.equal(result.meal_id, original.meal_id);
  assert.notEqual(id(copied), id(line));
  assert.deepEqual([copied.food_id, copied.amount, copied.unit, copied.day], [id(food), 1, 'serving', day]);
  assert.deepEqual(nutrient(copied, 'protein'), vector(4, { estimate: 4 }));
  assert.deepEqual(nutrient(result, 'protein'), total(12, { estimate: 12 }));
});

test('intake amendments keep omitted fields, replace the whole vector, and move between live meals', t => {
  const { hub } = setup(t);
  const food = save(hub, { ...item('Synthetic amendment', 6), nutrients: {
    protein: { value: 6, unit: 'g' }, fibre: { value: 2, unit: 'g' } } });
  const otherFood = save(hub, item('Synthetic second amendment', 16));
  const oldMeal = meal(hub, food, 50);
  const line = first(oldMeal, 'items');
  const target = meal(hub, otherFood, 100, 'g', next);
  const patch = (set: JsonObject) => first(hub.amend({ changes: [{ type: 'intake', id: id(line), set }] }), 'changes');
  assert.throws(() => patch({}), /amendment.*set.*field/i);
  const corrected = patch({ nutrients: { sodium: { value: 250, unit: 'mg', basis: 'lab' } }, note: 'synthetic correction' });
  const after = object.parse(corrected.after);
  assert.deepEqual(nutrient(object.parse(corrected.before), 'protein'), vector(3, { label: 3 }));
  assert.deepEqual(nutrient(after, 'sodium'), vector(250, { lab: 250 }, false, 'mg'));
  assert.equal(nutrient(after, 'fibre'), undefined);
  assert.deepEqual([after.food_id, after.amount, after.unit, after.grams, after.meal_event_id, after.basis],
    [food, 50, 'g', 50, oldMeal.meal_id, 'label']);
  assert.throws(() => patch({ amount: 30, nutrients: {} }), /either a food quantity change/);
  const moved = object.parse(patch({ meal_id: target.meal_id }).after);
  assert.deepEqual([moved.day, moved.meal_event_id, moved.note], [next, target.meal_id, 'synthetic correction']);
  assert.deepEqual(nutrient(moved, 'sodium'), vector(250, { lab: 250 }, false, 'mg'));
  const recreated = object.parse(patch({ food_id: otherFood }).after);
  assert.deepEqual([recreated.food_id, recreated.amount, recreated.unit, recreated.day, recreated.note],
    [otherFood, 50, 'g', next, 'synthetic correction']);
  assert.deepEqual(nutrient(recreated, 'protein'), vector(8, { label: 8 }));
  assert.equal(nutrient(recreated, 'sodium'), undefined);
});

test('deleting and restoring a meal affects only its own live intakes and preserves tombstones', t => {
  const { hub } = setup(t);
  const food = save(hub, item('Synthetic deletion', 10));
  const logged = first(hub.logIntake({ meals: [{ day, slot: 'dinner', items: [
    { food_id: food, amount: 100, unit: 'g' }, { food_id: food, amount: 200, unit: 'g' },
  ] }] }), 'meals');
  const [previous, live] = list(logged, 'items');
  assert.ok(previous && live);
  hub.amend({ changes: [{ type: 'intake', id: id(previous), delete: true }] });
  const deletion = first(hub.amend({ changes: [{ type: 'event', id: logged.meal_id, delete: true }] }), 'changes');
  assert.deepEqual(object.parse(deletion.children).intake, { count: 1, ids: [id(live)], truncated: false });
  assert.deepEqual(list(hub.getRecords({ types: ['intake'] }), 'records'), []);
  const deleted = list(hub.getRecords({ types: ['intake'], include_deleted: true }), 'records');
  assert.equal(deleted.find(row => id(row) === id(live))?.deletion_id, object.parse(deletion.after).deletion_id);
  assert.throws(() => hub.amend({ changes: [{ type: 'intake', id: id(live), restore: true }] }), /Restore the parent/);
  hub.amend({ changes: [{ type: 'event', id: logged.meal_id, restore: true }] });
  const results = hub.getRecords({ types: ['intake'] });
  assert.deepEqual(list(results, 'records').map(id), [id(live)]);
  assert.deepEqual(nutrient(first(results, 'days'), 'protein'), total(20, { label: 20 }));
});

test('recent and frequent find live catalogued foods and ad-hoc line ids within the selected slot', t => {
  const { hub } = setup(t);
  const a = save(hub, item('Synthetic A', 10));
  const b = save(hub, item('Synthetic B', 20));
  const old = first(hub.logIntake({ meals: [{ day, slot: 'lunch', items: [
    { food_id: a, amount: 100, unit: 'g' }, { food_id: a, amount: 50, unit: 'g' },
    { name: 'Synthetic ad hoc', basis: 'estimate', nutrients: { protein: { value: 7, unit: 'g' } } },
  ] }] }), 'meals');
  meal(hub, b, 100, 'g', next);
  const recent = hub.findFoods({ mode: 'recent', slot: 'lunch', limit: 1 });
  assert.equal(id(first(recent, 'foods')), b);
  assert.equal(recent.truncated, true);
  const adHoc = first(recent, 'ad_hoc');
  assert.equal(adHoc.intake_id, list(old, 'items')[2]?.id);
  assert.deepEqual(nutrient(adHoc, 'protein'), vector(7, { estimate: 7 }));
  const frequent = hub.findFoods({ mode: 'frequent', slot: 'lunch' });
  assert.deepEqual(list(frequent, 'foods').map(row => [id(row), row.uses]), [[a, 2], [b, 1]]);
  assert.deepEqual(list(hub.findFoods({ mode: 'recent', slot: 'dinner' }), 'foods'), []);
});

test('the nutrition importer reconciles keyed meals and preserves local conflicts and item atomicity', async t => {
  const { home, hub } = setup(t);
  const source = { key: 'synthetic-import', name: 'Synthetic nutrition source' };
  const run = (items: JsonObject[], dry_run = false) => ingest(source, (async function* () { yield* items; })(), { dry_run }, useHome(home));
  const importedFood = (protein: number) => ({ type: 'food', source_key: 'one-food', data: item('Synthetic imported food', protein) });
  const firstFood = await run([importedFood(10)]);
  assert.deepEqual(firstFood.counts.map(row => [row.record_type, row.day, row.stored]), [['food', null, 1]]);
  const food = id(first(hub.getRecords({ types: ['food'] }), 'records'));
  const adapterMeal = (key: string, items: JsonObject[], date = day) => ({
    type: 'meal', source_key: key, data: { day: date, slot: 'lunch', items },
  });
  const linked = (key: string, amount: number) => ({ food_id: food, amount, unit: 'g', source_key: key });
  await run([adapterMeal('meal-a', [linked('line-a', 100), linked('local', 100), linked('removed', 100)])]);
  const before = list(hub.getRecords({ types: ['intake'] }), 'records');
  const local = before.find(row => row.source_key === 'local');
  const line = before.find(row => row.source_key === 'line-a');
  assert.ok(local && line);
  hub.amend({ changes: [{ type: 'intake', id: id(local), set: { note: 'synthetic local note' } }] });
  const input = [importedFood(20),
    adapterMeal('meal-a', [linked('line-a', 50), linked('local', 200), linked('new', 10)], next),
    adapterMeal('meal-b', [linked('line-a', 300)], day)];
  const preview = await run(input, true);
  assert.equal(first(hub.getRecords({ types: ['intake'], ids: [id(line)] }), 'records').day, day);
  const applied = await run(input);
  assert.deepEqual(applied, preview);
  assert.deepEqual(applied.counts.map(row => [row.record_type, row.day, row.changed, row.stored, row.removed, row.conflicts, row.refused]),
    [['food', null, 1, 0, 0, 0, 0], ['event', next, 1, 0, 0, 0, 0], ['intake', next, 1, 1, 1, 1, 0],
      ['event', day, 0, 0, 0, 0, 1], ['intake', day, 0, 0, 0, 0, 1]]);
  assert.match(applied.refused[0]?.reason ?? '', /different parent/);
  assert.equal(applied.conflicts[0]?.source_key, 'local');
  const rows = hub.getRecords({ types: ['intake'] });
  const updated = list(rows, 'records').find(row => row.source_key === 'line-a');
  const kept = list(rows, 'records').find(row => row.source_key === 'local');
  assert.ok(updated && kept);
  assert.deepEqual([id(updated), updated.amount, updated.day, id(kept), kept.amount, kept.note],
    [id(line), 50, next, id(local), 100, 'synthetic local note']);
  assert.deepEqual(nutrient(updated, 'protein'), vector(10, { label: 10 }));
  assert.deepEqual(nutrient(first(rows, 'days'), 'protein'), total(22, { label: 22 }));
  const repeat = await run([input[1] ?? {}]);
  assert.equal(repeat.counts.find(row => row.record_type === 'event')?.unchanged, 1);
  assert.equal(repeat.conflicts[0]?.source_key, 'local');
  hub.amend({ changes: [{ type: 'event', id: updated.meal_event_id, set: { note: 'synthetic local meal' } }] });
  const withExtra = adapterMeal('meal-a', [
    linked('line-a', 50), linked('local', 200), linked('new', 10), linked('temporary', 20),
  ], next);
  await run([withExtra]);
  const reverted = await run([input[1] ?? {}]);
  assert.equal(reverted.counts.find(row => row.record_type === 'event')?.unchanged, 1);
  assert.equal(reverted.counts.find(row => row.record_type === 'intake')?.removed, 1);
  const temporary = list(hub.getRecords({ types: ['intake'], include_deleted: true }), 'records')
    .find(row => row.source_key === 'temporary');
  assert.ok(temporary?.deleted_at);
  const returned = adapterMeal('meal-a', [
    linked('line-a', 50), linked('local', 200), linked('new', 10), linked('temporary', 30),
  ], next);
  const restoration = await run([returned]);
  assert.equal(restoration.counts.find(row => row.record_type === 'intake')?.changed, 1);
  const restored = first(hub.getRecords({ types: ['intake'], ids: [id(temporary)] }), 'records');
  assert.deepEqual([restored.deleted_at, restored.amount, nutrient(restored, 'protein')],
    [null, 30, vector(6, { label: 6 })]);
  hub.amend({ changes: [{ type: 'intake', id: id(temporary), delete: true }] });
  const skipped = await run([returned]);
  assert.equal(skipped.counts.find(row => row.record_type === 'intake')?.skipped_deleted, 1);
  assert.ok(first(hub.getRecords({ types: ['intake'], ids: [id(temporary)], include_deleted: true }), 'records').deleted_at);
});

test('food responses bound lists while search and logging still use the full definition', async t => {
  const { home, hub } = setup(t);
  const food = { ...item('Synthetic multi-serving food', 10),
    aliases: Array.from({ length: 101 }, (_, index) => `synthetic alias ${index}`),
    servings: Array.from({ length: 101 }, (_, index) => ({ name: `portion ${index}`, amount: index + 1 })) };
  const client = await stdio(home, t);
  const saved = first(await call(client, 'save_food', { foods: [food] }), 'foods');
  for (const field of ['aliases', 'servings']) {
    const projected = object.parse(saved[field]);
    assert.equal(z.array(z.unknown()).parse(projected.items).length, 100);
    assert.equal(projected.count, 101);
    assert.equal(projected.truncated, true);
  }
  const found = first(await call(client, 'find_foods', { queries: ['synthetic alias 100'] }), 'queries');
  assert.equal(id(first(found, 'foods')), id(saved));
  const logged = meal(hub, id(saved), 1, 'portion 100');
  assert.equal(first(logged, 'items').grams, 101);
});

test('invalid nutrition inputs cause no writes and ordinary reported and stored units echo distinctly', async t => {
  const { home, hub } = setup(t);
  const client = await stdio(home, t);
  const invalid = await client.callTool({ name: 'save_food', arguments: {
    foods: [{ ...item('Invalid synthetic food', 4), nutrients: { protein: { value: 'four', unit: 'g' } } }],
  } });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent, undefined);
  const prototype: unknown = JSON.parse('{"__proto__":{"value":1,"unit":"g"}}');
  const poisoned = await client.callTool({ name: 'save_food', arguments: {
    foods: [{ ...item('Invalid synthetic food', 4), nutrients: prototype }],
  } });
  assert.equal(poisoned.isError, true);
  assert.match(JSON.stringify(poisoned.structuredContent), /__proto__/);
  assert.equal(list(hub.getRecords({ types: ['food'] }), 'records').length, 0);
  const saved = first(await call(client, 'save_food', { foods: [{
    ...item('Synthetic salted food', 4), nutrients: { sodium: { value: 1, unit: 'g' } },
  }] }), 'foods');
  const sodium = object.parse(nutrient(saved, 'sodium'));
  assert.equal(sodium.unit, 'mg');
  assert.ok(Math.abs(z.number().parse(sodium.amount) - 1000) < 1e-10);
  const reported = first(object.parse(saved.reported), 'items');
  assert.deepEqual([reported.reported_value, reported.reported_unit, reported.unit, reported.metric],
    ['1', 'g', 'mg', 'sodium']);
});

test('a day-only meal without a vocabulary slot time uses noon and remains findable by slot', async t => {
  const { home, hub } = setup(t);
  const food = save(hub, item('Synthetic slot fixture', 4));
  const client = await stdio(home, t);
  const logged = await call(client, 'log_intake', { meals: [{ day, slot: 'Second Breakfast',
    items: [{ food_id: food, amount: 50, unit: 'g' }] }] });
  const newMeal = first(logged, 'meals');
  const intake = first(newMeal, 'items');
  assert.deepEqual([intake.start_utc, intake.time_precision, intake.day], ['2000-03-02T12:00:00.000Z', 'day', day]);
  assert.deepEqual(nutrient(newMeal, 'protein'), total(2, { label: 2 }));
  const found = await call(client, 'find_foods', { mode: 'recent', slot: 'SECOND BREAKFAST' });
  assert.equal(id(first(found, 'foods')), food);
});

function sourceImport(home: string, root: string, items: JsonObject[], key = 'fixture-diary') {
  const module = join(root, 'diary.mjs');
  writeFileSync(module, `export default {
    source: { key: ${JSON.stringify(key)}, name: 'Synthetic diary' },
    async *read() { yield* ${JSON.stringify(items)}; }
  };`);
  return object.parse(JSON.parse(cli(home, ['import', module])));
}

function sourceMeal(source_key: string, items: JsonObject[], date = day) {
  return { type: 'meal', source_key, data: { day: date, slot: 'dinner', items } };
}

function sourceFood(source_key: string, data: JsonObject) {
  return { type: 'food', source_key, data };
}

function adHoc(source_key: string, value: number, basis = 'estimate') {
  return { source_key, name: 'Synthetic portion', basis, nutrients: { protein: { value, unit: 'g' } } };
}

test('the CLI refuses a meal in the generic event form without moving the existing keyed meal', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  sourceImport(home, root, [sourceMeal('meal-1', [adHoc('line-1', 8)])]);
  const attack = { type: 'event', source_key: 'meal-1', data: {
    kind: 'ＭＥＡＬ', start: '2000-03-03T19:00:00Z', basis: 'imported', attributes: { slot: 'dinner' },
  } };
  const report = sourceImport(home, root, [attack]);
  assert.match(z.string().parse(first(report, 'refused').reason), /meal.*meal item/i);
  assert.deepEqual(sourceImport(home, root, [attack]), report);
  const read = await call(client, 'get_records', { types: ['intake'] });
  assert.deepEqual(list(read, 'records').map(row => [row.source_key, row.day]), [['line-1', day]]);
  assert.deepEqual(nutrient(first(read, 'days'), 'protein'), total(8, { estimate: 8 }));
});

test('the CLI rolls back meal and food imports that fail tool aggregate checks and continues the run', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  const mealOverflow = sourceMeal('overflow', [adHoc('big-a', 1e308, 'label'), adHoc('big-b', 1e308)], day);
  const firstBig = sourceMeal('large-but-finite', [adHoc('large-original', 1e308)], '2000-03-01');
  const dayOverflow = sourceMeal('day-overflow', [adHoc('too-many', 1e308)], '2000-03-01');
  const recipeOf = (a: number, b: number) => ({ kind: 'recipe', name: 'Synthetic overflow recipe', basis: 'computed',
    yield: { grams: 200 }, ingredients: [{ food_id: a, amount: 100, unit: 'g' }, { food_id: b, amount: 100, unit: 'g' }] });
  const hugeA = first(await call(client, 'save_food', { foods: [item('Large label component', 1e308)] }), 'foods');
  const hugeB = first(await call(client, 'save_food', { foods: [{ ...item('Large estimated component', 1e308), basis: 'estimate' }] }), 'foods');
  const recipe = recipeOf(id(hugeA), id(hugeB));
  for (const [tool, args] of [['log_intake', { meals: [mealOverflow.data] }], ['save_food', { foods: [recipe] }]] as const) {
    const rejected = await client.callTool({ name: tool, arguments: args });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected.structuredContent), /supported numeric range/);
  }
  const report = sourceImport(home, root, [
    mealOverflow, firstBig, dayOverflow, sourceFood('bad-recipe', recipe),
    sourceMeal('healthy', [adHoc('healthy-line', 4)], next),
  ]);
  assert.deepEqual(list(report, 'refused').map(row => row.source_key), ['overflow', 'day-overflow', 'bad-recipe']);
  assert.ok(list(report, 'refused').every(row => /supported numeric range/.test(String(row.reason))));
  const read = await call(client, 'get_records', { types: ['intake', 'food'] });
  assert.deepEqual(list(read, 'records').filter(row => row.type === 'intake').map(row => [row.source_key, row.day]),
    [['healthy-line', next], ['large-original', '2000-03-01']]);
  assert.deepEqual(nutrient(first(read, 'days'), 'protein'), total(4, { estimate: 4 }));
  assert.equal(list(read, 'records').some(row => row.source_key === 'bad-recipe'), false);
});

test('tool results, stored change snapshots and legacy replays keep internal content hashes private', async t => {
  const { home, db } = setup(t);
  const client = await stdio(home, t);
  const args = { request_key: 'fixture-receipt', foods: [{ ...item('Synthetic keyed food', 8), source_key: 'fixture-food',
    aliases: Array.from({ length: 101 }, (_, index) => `Synthetic alias ${index}`),
  }] };
  const saved = await call(client, 'save_food', args);
  const food = first(saved, 'foods');
  const logArgs = { request_key: 'fixture-intake-receipt', meals: [{ day, slot: 'lunch',
    items: [{ food_id: id(food), amount: 100, unit: 'g', source_key: 'fixture-intake' }],
  }] };
  const logged = await call(client, 'log_intake', logArgs);
  const loggedMeal = first(logged, 'meals');
  const loggedLine = first(loggedMeal, 'items');
  const found = await call(client, 'find_foods', { queries: ['Synthetic alias 100'] });
  const history = await call(client, 'get_records', { types: ['change', 'food', 'intake'] });
  const amendArgs = { request_key: 'fixture-amend-receipt', changes: [
    { type: 'intake', id: id(loggedLine), set: { note: 'Synthetic note' } },
  ] };
  const amended = await call(client, 'amend', amendArgs);
  for (const response of [saved, logged, found, history, amended]) assert.doesNotMatch(JSON.stringify(response), /"content_hash":/);
  assert.equal(object.parse(food.aliases).truncated, true);
  assert.ok(db.find('food', { id: id(food) })?.content_hash);
  assert.ok(db.find('intake', { source_key: 'fixture-intake' })?.content_hash);
  assert.ok(db.rows('change_log').every(change => !String(change.after).includes('"content_hash"')));
  const foodLog = db.find('change_log', { tbl: 'food' });
  const receipt = db.find('request_key', { key: args.request_key });
  assert.ok(foodLog && receipt);
  db.atomic(() => db.update('change_log', id(foodLog), { after: JSON.stringify({
    ...object.parse(JSON.parse(String(foodLog.after))), content_hash: JSON.stringify(args.foods[0]),
  }) }));
  // request_key has a text primary key. Replace its response using the old wire shape.
  const sqlite = new DatabaseSync(join(home, 'health.db'));
  try {
    const replace = sqlite.prepare('UPDATE request_key SET response = ? WHERE key = ?');
    replace.run(JSON.stringify({
      ...saved, foods: [{ ...food, content_hash: JSON.stringify(args.foods[0]) }],
    }), args.request_key);
    const { end_utc, end_offset_min, ...legacyLine } = loggedLine;
    replace.run(JSON.stringify({
      ...logged, meals: [{ ...loggedMeal, items: [{ ...legacyLine, content_hash: 'synthetic hidden intake input' }] }],
    }), logArgs.request_key);
    const change = first(amended, 'changes');
    replace.run(JSON.stringify({ ...amended, changes: [{ ...change,
      before: { ...object.parse(change.before), content_hash: 'synthetic hidden intake input' },
      after: { ...object.parse(change.after), content_hash: 'synthetic hidden intake input' },
    }] }), amendArgs.request_key);
  } finally {
    sqlite.close();
  }
  assert.doesNotMatch(JSON.stringify(await call(client, 'get_records', { types: ['change'] })), /"content_hash":/);
  assert.deepEqual(await call(client, 'save_food', args), saved);
  const replayed = first(await call(client, 'log_intake', logArgs), 'meals');
  const { end_utc, end_offset_min, ...legacyLine } = loggedLine;
  assert.deepEqual(first(replayed, 'items'), legacyLine);
  assert.deepEqual(await call(client, 'amend', amendArgs), amended);
});

test('amending a meal normalises its slot for discovery without changing exact time', async t => {
  const { home, hub } = setup(t);
  const food = save(hub, item('Synthetic slot food', 10));
  const client = await stdio(home, t);
  const logged = first(await call(client, 'log_intake', { meals: [{ at: '2000-03-02T19:00:00Z',
    slot: 'dinner', items: [{ food_id: food, amount: 100, unit: 'g' }],
  }] }), 'meals');
  const changed = first(await call(client, 'amend', { changes: [{ type: 'event', id: logged.meal_id,
    set: { attributes: { slot: ' ＢＲＥＡＫＦＡＳＴ ', synthetic: 'value' } },
  }] }), 'changes');
  assert.deepEqual(object.parse(changed.after).attributes, { slot: 'breakfast', synthetic: 'value' });
  assert.equal(object.parse(changed.after).start_utc, '2000-03-02T19:00:00.000Z');
  for (const mode of ['recent', 'frequent']) {
    assert.equal(id(first(await call(client, 'find_foods', { mode, slot: 'Breakfast' }), 'foods')), food);
    assert.deepEqual(list(await call(client, 'find_foods', { mode, slot: 'dinner' }), 'foods'), []);
  }
});

test('day-precision meal amendments re-anchor the day and slot, with a noon fallback', async t => {
  const { home, hub } = setup(t);
  const food = save(hub, item('Synthetic nominal food', 10));
  const client = await stdio(home, t);
  const logged = first(await call(client, 'log_intake', { meals: [{ day, slot: 'dinner', tz: 'Asia/Tokyo',
    items: [{ food_id: food, amount: 100, unit: 'g' }],
  }] }), 'meals');
  const amend = async (set: JsonObject) => object.parse(first(await call(client, 'amend', {
    changes: [{ type: 'event', id: logged.meal_id, set }],
  }), 'changes').after);
  const slotOnly = await amend({ attributes: { slot: 'breakfast' } });
  assert.deepEqual([slotOnly.day, slotOnly.start_utc, slotOnly.start_offset_min],
    [day, '2000-03-02T08:00:00.000Z', 0]);
  const dayOnly = await amend({ start: next });
  assert.deepEqual([dayOnly.day, dayOnly.start_utc], [next, '2000-03-03T08:00:00.000Z']);
  const both = await amend({ start: '2000-03-04', attributes: {} });
  assert.deepEqual([both.day, both.start_utc, both.time_precision], ['2000-03-04', '2000-03-04T12:00:00.000Z', 'day']);
  const line = first(await call(client, 'get_records', { types: ['intake'] }), 'records');
  assert.deepEqual([line.day, line.start_utc, line.meal_event_id], [both.day, both.start_utc, logged.meal_id]);
});

test('sum metrics reject offset display rules in define and init while additive display splits work', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  const definition = { key: 'synthetic_display', name: 'Synthetic display nutrient', description: '',
    category: 'nutrient', unit: 'g', value_type: 'number', daily_reducer: 'sum',
    display_unit: 'display', conversions: [{ unit: 'display', factor: 2, offset: 1 }],
  };
  const invalid = await client.callTool({ name: 'define', arguments: { metrics: [definition] } });
  assert.equal(invalid.isError, true);
  assert.match(JSON.stringify(invalid.structuredContent), /conversion.*offset/i);
  const file = join(root, 'vocabulary.json');
  writeFileSync(file, JSON.stringify({ metrics: [definition] }));
  const init = spawnSync(process.execPath, ['src/hh.ts', 'init', '--time-zone', 'Etc/UTC', '--vocabulary', file],
    { env: { ...process.env, HEALTH_HUB_HOME: join(root, 'bad-vocabulary') }, encoding: 'utf8' });
  assert.equal(init.status, 1);
  assert.match(init.stderr, /conversion.*offset/i);
  await call(client, 'define', { metrics: [{ ...definition, conversions: [{ unit: 'display', factor: 2 }] }] });
  const output = await call(client, 'log_intake', { meals: [{ day, slot: 'lunch', items: [
    { name: 'Synthetic label portion', basis: 'label', nutrients: { synthetic_display: { value: 2, unit: 'display' } } },
    { name: 'Synthetic estimate portion', basis: 'estimate', nutrients: { synthetic_display: { value: 6, unit: 'g' } } },
  ] }] });
  assert.deepEqual(nutrient(first(output, 'days'), definition.key), total(5, { label: 2, estimate: 3 }, true, 'display'));
});

test('intake reads return both meal endpoints and both original offsets', async t => {
  const { home } = setup(t);
  const client = await stdio(home, t);
  const meal = first(await call(client, 'log_intake', { meals: [{
    at: '2000-03-02T08:00:00-04:00', slot: 'lunch', items: [adHoc('interval-line', 4)],
  }] }), 'meals');
  await call(client, 'amend', { changes: [{ type: 'event', id: meal.meal_id, set: { end: '2000-03-02T14:00:00+01:00' } }] });
  const line = first(await call(client, 'get_records', { types: ['intake'] }), 'records');
  assert.deepEqual([line.start_utc, line.start_offset_min, line.end_utc, line.end_offset_min, line.meal_event_id],
    ['2000-03-02T12:00:00.000Z', -240, '2000-03-02T13:00:00.000Z', 60, meal.meal_id]);
});

test('meal import refuses local copy and save-as-food operations and proceeds to the next item', t => {
  const { home, root, hub } = setup(t);
  const original = sourceMeal('first-meal', [adHoc('first-line', 8)]);
  sourceImport(home, root, [original]);
  const existing = first(hub.getRecords({ types: ['intake'] }), 'records');
  const report = sourceImport(home, root, [
    sourceMeal('first-meal', [{ from_intake_id: id(existing), source_key: 'first-line', scale: 2 }]),
    sourceMeal('new-food', [{ ...adHoc('ad-hoc', 10), amount: 100, unit: 'g', save_as_food: true }]),
    sourceMeal('healthy-meal', [adHoc('healthy-line', 3)], next),
  ]);
  const refusals = list(report, 'refused');
  assert.deepEqual(refusals.map(row => row.source_key), ['first-meal', 'new-food']);
  assert.match(String(refusals[0]?.reason), /from_intake_id/i);
  assert.match(String(refusals[1]?.reason), /save_as_food/i);
  assert.equal(list(hub.getRecords({ types: ['food'] }), 'records').length, 0);
  const kept = first(hub.getRecords({ types: ['intake'], ids: [id(existing)] }), 'records');
  assert.deepEqual(nutrient(kept, 'protein'), vector(8, { estimate: 8 }));
  assert.equal(first(hub.getRecords({ types: ['intake'], from_day: next }), 'records').source_key, 'healthy-line');
});

test('one import resolves recipe and meal food keys in source order and never crosses sources', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  const ingredient = sourceFood('ingredient', item('Synthetic keyed ingredient', 12));
  const recipe = sourceFood('recipe', { kind: 'recipe', name: 'Synthetic keyed recipe', basis: 'computed',
    ingredients: [{ food_key: 'ingredient', amount: 50, unit: 'g' }], yield: { servings: 2 } });
  const linkedMeal = sourceMeal('meal-from-keys', [{ food_key: 'recipe', source_key: 'recipe-intake', amount: 1, unit: 'serving' }]);
  const report = sourceImport(home, root, [
    sourceMeal('too-early', [{ food_key: 'recipe', source_key: 'early-line', amount: 1, unit: 'serving' }]),
    ingredient, recipe, linkedMeal,
  ]);
  assert.deepEqual(list(report, 'refused').map(row => row.source_key), ['too-early']);
  assert.match(z.string().parse(first(report, 'refused').reason), /recipe.*fixture-diary/);
  const read = await call(client, 'get_records', { types: ['food', 'intake'] });
  const records = list(read, 'records');
  const savedRecipe = records.find(row => row.source_key === 'recipe');
  const savedIngredient = records.find(row => row.source_key === 'ingredient');
  const intake = records.find(row => row.source_key === 'recipe-intake');
  assert.ok(savedRecipe && savedIngredient && intake);
  assert.equal(intake.food_id, id(savedRecipe));
  assert.equal(first(object.parse(savedRecipe.ingredients), 'items').food_id, id(savedIngredient));
  assert.deepEqual(nutrient(first(read, 'days'), 'protein'), total(3, { label: 3 }));
  const rerun = sourceImport(home, root, [ingredient, recipe, linkedMeal]);
  assert.deepEqual(list(rerun, 'counts').map(row => [row.record_type, row.unchanged]), [['food', 2], ['event', 1], ['intake', 1]]);
  const other = sourceImport(home, root, [recipe, linkedMeal], 'other-source');
  assert.deepEqual(list(other, 'refused').map(row => row.source_key), ['recipe', 'meal-from-keys']);
  const invalidTool = await client.callTool({ name: 'log_intake', arguments: {
    meals: [{ ...linkedMeal.data, items: [{ food_key: 'recipe', amount: 1, unit: 'serving' }] }],
  } });
  assert.equal(invalidTool.isError, true);
  assert.equal(invalidTool.structuredContent, undefined);
  const invalidRecipe = await client.callTool({ name: 'save_food', arguments: { foods: [recipe.data] } });
  assert.equal(invalidRecipe.isError, true);
  assert.equal(invalidRecipe.structuredContent, undefined);
});

test('a copied meal uses the revised named serving while the original stays frozen', t => {
  const { hub } = setup(t);
  const food = { ...item('Synthetic scoop food', 8), servings: [{ name: 'scoop', amount: 50 }] };
  const foodId = save(hub, food);
  const original = meal(hub, foodId, 2, 'scoop');
  const saved = first(original, 'items');
  save(hub, { ...food, id: foodId, servings: [{ name: 'scoop', amount: 80 }] });
  const copied = first(hub.logIntake({ meals: [{ copy_from_meal_id: original.meal_id, day: next }] }), 'meals');
  const nextLine = first(copied, 'items');
  assert.deepEqual([nextLine.amount, nextLine.unit, nextLine.grams], [2, 'scoop', 160]);
  assert.deepEqual(nutrient(copied, 'protein'), total(12.8, { label: 12.8 }));
  const previous = first(hub.getRecords({ types: ['intake'], ids: [id(saved)] }), 'records');
  assert.equal(previous.grams, 100);
  assert.deepEqual(nutrient(previous, 'protein'), vector(8, { label: 8 }));
});

test('import refuses a source key belonging to a different event kind in either direction', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  const event = (source_key: string, kind: string, observations: JsonObject[] = []) => ({
    type: 'event', source_key, data: { kind, start: '2000-03-02T19:00:00Z', basis: 'device', observations },
  });
  const sleep = event('sleep-key', 'sleep', [{ source_key: 'score', metric: 'sleep_score', value: 80 }]);
  const emptyMeal = sourceMeal('empty-meal', []);
  const filledMeal = sourceMeal('filled-meal', [adHoc('existing-line', 8)]);
  sourceImport(home, root, [sleep, event('empty-event', 'sauna'), emptyMeal, filledMeal]);
  const read = () => call(client, 'get_records', { types: ['event', 'intake', 'observation'] });
  const before = await read();
  const replacement = [
    sourceMeal('sleep-key', [adHoc('wrong-line', 10)]),
    sourceMeal('empty-event', []),
    event('empty-meal', 'sauna'),
    event('filled-meal', 'sauna'),
    event('sleep-key', 'sauna'),
  ];
  const report = sourceImport(home, root, replacement);
  const refused = list(report, 'refused');
  assert.deepEqual(refused.map(row => [row.source_key, row.record_type]), [
    ['sleep-key', 'event'], ['empty-event', 'event'], ['empty-meal', 'event'], ['filled-meal', 'event'], ['sleep-key', 'event'],
  ]);
  for (const entry of refused) assert.match(z.string().parse(entry.reason), /different kind/i);
  assert.deepEqual(await read(), before);
  assert.deepEqual(sourceImport(home, root, replacement), report);
});

test('intake corrections refuse aliases carrying factors and name the canonical metric', async t => {
  const { home } = setup(t);
  const client = await stdio(home, t);
  await call(client, 'define', { metrics: [{
    key: 'synthetic_trace', name: 'Synthetic trace', description: 'Fixture nutrient', category: 'nutrient',
    unit: 'mg', value_type: 'number', daily_reducer: 'sum',
    aliases: ['trace plain', { alias: 'trace factored', input_factor: 1 }],
  }] });
  const logged = first(await call(client, 'log_intake', { meals: [{ day, slot: 'dinner', items: [{
    name: 'Synthetic salted food', basis: 'label', nutrients: { salt_equivalent: { value: 2.54, unit: 'g' } },
  }] }] }), 'meals');
  const line = first(logged, 'items');
  const patch = (name: string, value: number, unit: string) => ({ changes: [{
    type: 'intake', id: id(line), set: { nutrients: { [name]: { value, unit, basis: 'label' } } },
  }] });
  for (const [name, value, unit, key] of [
    ['salt_equivalent', 2.54, 'g', 'sodium'], ['trace factored', 2, 'mg', 'synthetic_trace'],
  ] as const) {
    const refusal = await client.callTool({ name: 'amend', arguments: patch(name, value, unit) });
    assert.equal(refusal.isError, true);
    assert.match(JSON.stringify(refusal.structuredContent), new RegExp(`input factor.*${key}`, 'i'));
  }
  const read = await call(client, 'get_records', { types: ['intake'], ids: [id(line)] });
  assert.deepEqual(nutrient(first(read, 'records'), 'sodium'), nutrient(line, 'sodium'));
  const corrected = first(await call(client, 'amend', patch('trace plain', 7, 'mg')), 'changes');
  assert.deepEqual(nutrient(object.parse(corrected.after), 'synthetic_trace'), vector(7, { label: 7 }, false, 'mg'));
});

test('refused logging units list usable capped servings and convertible units', async t => {
  const { hub, home } = setup(t);
  const servings = [{ name: 'pack', amount: 25 }, ...Array.from({ length: 100 }, (_, i) => ({
    name: `portion ${String(i).padStart(3, '0')}`, amount: 30,
  }))];
  const food = save(hub, { ...item('Synthetic portions', 5), servings });
  const recipe = save(hub, { name: 'Synthetic gram recipe', kind: 'recipe', basis: 'computed',
    ingredients: [{ food_id: food, amount: 100, unit: 'g' }], yield: { grams: 100 } });
  const client = await stdio(home, t);
  const refuse = async (food_id: number, unit: string) => {
    const reply = await client.callTool({ name: 'log_intake', arguments: {
      meals: [{ day, slot: 'lunch', items: [{ food_id, amount: 1, unit }] }],
    } });
    assert.equal(reply.isError, true);
    return object.parse(object.parse(reply.structuredContent).error);
  };
  const mass = await refuse(food, 'cup');
  const namedServings = object.parse(mass.servings);
  assert.deepEqual(namedServings, { items: servings.slice(0, 100).map(item => item.name), count: 101, truncated: true });
  assert.deepEqual(mass.units, { items: ['g', 'mg', 'kg', 'µg', 'μg', 'ug', 'mcg', 'ng', 'oz', 'lb'], count: 10, truncated: false });
  for (const foodId of [food, recipe]) {
    assert.equal((await refuse(foodId, '   ')).message, 'Provide a nonblank unit');
  }
  const gramsOnly = await refuse(recipe, 'serving');
  assert.deepEqual(gramsOnly.units, { items: ['g'], count: 1, truncated: false });
  assert.deepEqual(gramsOnly.servings, { items: [], count: 0, truncated: false });
  const recipeUnit = await refuse(recipe, 'cup');
  assert.match(String(recipeUnit.message), /A recipe is logged in g or serving/);
  assert.deepEqual(recipeUnit.units, gramsOnly.units);
  assert.deepEqual(recipeUnit.servings, gramsOnly.servings);
  assert.deepEqual(list(hub.getRecords({ types: ['intake', 'event'] }), 'records'), []);
  const served = first(meal(hub, food, 1, 'pack'), 'items');
  assert.deepEqual([served.grams, nutrient(served, 'protein')], [25, vector(1.25, { label: 1.25 })]);
});

test('keyed diary lines keep their food link and freeze the nutrients and grams actually logged', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  const food = sourceFood('diary-food', item('Synthetic diary food', 20));
  const historical = { food_key: 'diary-food', source_key: 'historical', amount: 2, unit: 'old scoop', grams: 140,
    nutrients: { protein: { value: 7000, unit: 'mg', basis: 'label' }, fibre: { value: 3, unit: 'g' } } };
  const current = { food_key: 'diary-food', source_key: 'current', amount: 50, unit: 'g' };
  const withoutGrams = { ...historical, source_key: 'no-grams', grams: undefined, nutrients: {} };
  const inGrams = { ...current, source_key: 'in-grams', nutrients: { protein: { value: 4, unit: 'g' } } };
  const original = sourceMeal('diary-meal', [historical, current, withoutGrams, inGrams]);
  const invalid = sourceMeal('missing-nutrients', [{ ...current, source_key: 'grams-only', grams: 50 }]);
  const imported = sourceImport(home, root, [food, original, invalid]);
  const refused = list(imported, 'refused');
  assert.deepEqual(refused.map(row => row.source_key), ['missing-nutrients']);
  assert.match(String(refused[0]?.reason), /logged gram weight requires logged nutrients/);
  const catalogued = first(await call(client, 'get_records', { types: ['food'] }), 'records');
  const read = () => call(client, 'get_records', { types: ['intake'] });
  const saved = await read();
  const byKey = (result: JsonObject, key: string) => {
    const row = list(result, 'records').find(value => value.source_key === key);
    assert.ok(row);
    return row;
  };
  const line = byKey(saved, 'historical');
  assert.deepEqual([line.food_id, line.food_name, line.amount, line.unit, line.grams, line.basis, line.day],
    [catalogued.id, 'Synthetic diary food', 2, 'old scoop', 140, 'imported', day]);
  assert.deepEqual(nutrient(line, 'protein'), vector(7, { label: 7 }));
  assert.deepEqual(nutrient(line, 'fibre'), vector(3, { imported: 3 }));
  const fallback = byKey(saved, 'current');
  assert.deepEqual([fallback.food_id, fallback.grams, nutrient(fallback, 'protein')],
    [catalogued.id, 50, vector(10, { label: 10 })]);
  const missing = byKey(saved, 'no-grams');
  assert.deepEqual([missing.food_id, missing.grams, missing.nutrients], [catalogued.id, null, {}]);
  const measured = byKey(saved, 'in-grams');
  assert.deepEqual([measured.food_id, measured.grams, nutrient(measured, 'protein')],
    [catalogued.id, 50, vector(4, { imported: 4 })]);
  assert.equal(list(saved, 'records').length, 4);
  const replay = sourceImport(home, root, [original]);
  assert.equal(list(replay, 'counts').find(row => row.record_type === 'intake')?.unchanged, 4);
  const corrected = { ...historical, grams: 132, nutrients: { protein: { value: 8, unit: 'g' } } };
  const changed = sourceImport(home, root, [
    sourceFood('diary-food', item('Synthetic diary food', 40)), sourceMeal('diary-meal', [corrected, current, withoutGrams, inGrams]),
  ]);
  assert.equal(list(changed, 'counts').find(row => row.record_type === 'intake')?.changed, 1);
  const after = await read();
  const replaced = byKey(after, 'historical');
  assert.deepEqual([replaced.id, replaced.food_id, replaced.grams, nutrient(replaced, 'protein'), nutrient(replaced, 'fibre')],
    [line.id, catalogued.id, 132, vector(8, { imported: 8 }), undefined]);
  assert.deepEqual(byKey(after, 'current'), fallback);
  const tool = await client.callTool({ name: 'log_intake', arguments: {
    meals: [{ day, slot: 'dinner', items: [historical] }],
  } });
  assert.equal(tool.isError, true);
  assert.equal(tool.structuredContent, undefined);
});

test('food nutrients entered through factor-bearing aliases omit misleading reported amounts and units', async t => {
  const { home, db } = setup(t);
  const client = await stdio(home, t);
  const saved = first(await call(client, 'save_food', { foods: [{
    ...item('Synthetic seasoned food', 4), nutrients: {
      salt_equivalent: { value: 12.7, unit: 'g', reported_value: '12.70' },
      protein: { value: 4000, unit: 'mg', reported_value: '4000.00' },
    },
  }] }), 'foods');
  const read = first(await call(client, 'get_records', { types: ['food'], ids: [id(saved)] }), 'records');
  const rows = list(object.parse(read.reported), 'items');
  const salt = rows.find(row => row.metric === 'sodium');
  const protein = rows.find(row => row.metric === 'protein');
  assert.ok(salt && protein);
  assert.deepEqual([salt.reported_value, salt.reported_unit, salt.unit, salt.amount], [null, null, 'mg', 5000]);
  assert.deepEqual([protein.reported_value, protein.reported_unit, protein.unit, protein.amount], ['4000.00', 'mg', 'g', 4]);
  const sodium = db.find('metric', { key: 'sodium' });
  assert.ok(sodium);
  const stored = db.find('food_nutrient', { food_id: id(saved), metric_id: sodium.id ?? null });
  assert.ok(stored);
  assert.deepEqual([stored.reported_value, stored.reported_unit], [null, null]);
});

test('sum metrics refuse offset input conversions in define, init, and shared-unit recording', async t => {
  const { home, root } = setup(t);
  const client = await stdio(home, t);
  const metric = { key: 'summed_probe', name: 'Synthetic summed metric', description: 'Fixture',
    category: 'other', unit: 'g', value_type: 'number', daily_reducer: 'sum',
    conversions: [{ unit: 'offset_input', factor: 2, offset: 1 }] };
  const reply = await client.callTool({ name: 'define', arguments: { metrics: [metric] } });
  assert.equal(reply.isError, true);
  assert.match(JSON.stringify(reply.structuredContent), /conversion with an offset/i);
  const file = join(root, 'sum-offset.json');
  writeFileSync(file, JSON.stringify({ metrics: [metric] }));
  const init = spawnSync(process.execPath, ['src/hh.ts', 'init', '--time-zone', 'Etc/UTC', '--vocabulary', file],
    { env: { ...process.env, HEALTH_HUB_HOME: join(root, 'bad-sum-vocabulary') }, encoding: 'utf8' });
  assert.equal(init.status, 1);
  assert.match(init.stderr, /conversion with an offset/i);
  await call(client, 'define', { metrics: [{ ...metric, unit: '°C', conversions: [] }] });
  const record = { metric: metric.key, at: '2000-03-02T15:00:00Z', basis: 'device', value: 68, unit: '°F' };
  const conversion = await client.callTool({ name: 'record', arguments: { observations: [record] } });
  assert.equal(conversion.isError, true);
  assert.match(JSON.stringify(conversion.structuredContent), /conversion with an offset/i);
  const stored = first(await call(client, 'record', { observations: [{ ...record, value: 20, unit: '°C' }] }), 'observations');
  assert.deepEqual([stored.value, stored.unit], [20, '°C']);

  const amended = await client.callTool({ name: 'amend', arguments: {
    changes: [{ type: 'observation', id: id(stored), set: { value: 68, unit: '°F' } }],
  } });
  assert.equal(amended.isError, true);
  assert.match(JSON.stringify(amended.structuredContent), /conversion with an offset/i);
  const readback = first(await call(client, 'get_records', { types: ['observation'], ids: [id(stored)] }), 'records');
  assert.deepEqual([readback.value, readback.unit], [20, '°C']);

  const display = await client.callTool({ name: 'define', arguments: {
    metrics: [{ ...metric, unit: '°C', conversions: [], display_unit: '°F' }],
  } });
  assert.equal(display.isError, true);
  assert.match(JSON.stringify(display.structuredContent), /conversion with an offset/i);

  const nutrientKey = 'synthetic_summed_nutrient';
  await call(client, 'define', { metrics: [{ ...metric, key: nutrientKey, category: 'nutrient', unit: '°C', conversions: [] }] });
  const food = await client.callTool({ name: 'save_food', arguments: {
    foods: [{ ...item('Synthetic offset nutrient', 0), nutrients: { [nutrientKey]: { value: 68, unit: '°F' } } }],
  } });
  assert.equal(food.isError, true);
  assert.match(JSON.stringify(food.structuredContent), /conversion with an offset/i);
  assert.deepEqual(list(await call(client, 'get_records', { types: ['food'] }), 'records'), []);
});

test('fresh starter vocabulary has 34 source-neutral nutrients with their standard units and aliases', t => {
  const app = setup(t);
  const metrics = list(object.parse(app.hub.findVocabulary({ category: 'nutrient' })), 'entries');
  const expected = {
    energy: 'kcal', protein: 'g', fat: 'g', saturated_fat: 'g', trans_fat: 'g', monounsaturated_fat: 'g',
    polyunsaturated_fat: 'g', cholesterol: 'mg', carbohydrate: 'g', fibre: 'g', sugars: 'g', added_sugars: 'g',
    sodium: 'mg', potassium: 'mg', calcium: 'mg', iron: 'mg', magnesium: 'mg', zinc: 'mg', phosphorus: 'mg',
    selenium: 'µg', vitamin_a: 'µg', vitamin_c: 'mg', vitamin_d: 'µg', vitamin_e: 'mg', vitamin_k: 'µg',
    thiamin: 'mg', riboflavin: 'mg', niacin: 'mg', vitamin_b6: 'mg', folate: 'µg', vitamin_b12: 'µg',
    omega_3: 'mg', caffeine: 'mg', alcohol: 'g',
  };
  assert.deepEqual(Object.fromEntries(metrics.map(metric => [metric.key, metric.unit])), expected);
  assert.ok(metrics.every(metric => metric.daily_reducer === 'sum'));
  assert.doesNotMatch(JSON.stringify(metrics), /mnd_|MyNetDiary/);
  const aliases = list(object.parse(app.hub.findVocabulary({ names: ['sat fat', 'fiber', 'B6', 'omega-3'] })), 'names');
  assert.deepEqual(aliases.map(result => result.match), ['saturated_fat', 'fibre', 'vitamin_b6', 'omega_3']);
});

test('starter nutrients accept international label names and microgram spellings when logging', t => {
  const app = setup(t);
  const groups = [
    ['fibre', 'dietary fiber', 'dietary fibre', 'fiber', 'fibre'],
    ['carbohydrate', 'total carbohydrate', 'carbohydrates', 'carbs'],
    ['fat', 'total fat'],
    ['saturated_fat', 'saturated fat', 'saturates'],
    ['sugars', 'sugars', 'total sugars'],
    ['sodium', 'salt', 'salt_equivalent'],
  ];
  const names = groups.flatMap(([, ...values]) => values);
  const resolved = list(object.parse(app.hub.findVocabulary({ names })), 'names');
  assert.deepEqual(resolved.map(row => row.match), groups.flatMap(([key, ...values]) => values.map(() => key)));
  const nutrients = {
    salt: { value: 1, unit: 'g' },
    vitamin_a: { value: 20, unit: 'mcg' },
    folate: { value: 30, unit: 'ug' },
    niacin: { value: 3, unit: 'mg' },
    vitamin_e: { value: 1, unit: 'mg' },
  };
  const logged = app.hub.logIntake({ meals: [{ day, slot: 'lunch',
    items: [{ name: 'Fixture label', basis: 'self_report', nutrients }],
  }] });
  const panel = object.parse(first(first(logged, 'meals'), 'items').nutrients);
  assert.equal(object.parse(panel.sodium).amount, 1000 * (1 / 2.54));
  assert.deepEqual([object.parse(panel.vitamin_a).amount, object.parse(panel.vitamin_a).unit], [20, 'µg']);
  assert.deepEqual([object.parse(panel.folate).amount, object.parse(panel.folate).unit], [30, 'µg']);
  const vocabulary = new Map(list(object.parse(app.hub.findVocabulary({ category: 'nutrient' })), 'entries')
    .map(metric => [metric.key, metric]));
  const sodiumAliases = z.array(z.unknown()).parse(vocabulary.get('sodium')?.aliases);
  assert.deepEqual(sodiumAliases.filter(alias => typeof alias === 'object'), [
    { alias: 'salt', input_factor: 1 / 2.54 },
    { alias: 'salt_equivalent', input_factor: 1 / 2.54 },
  ]);
  for (const [key, name, basis] of [
    ['vitamin_a', 'Vitamin A', /retinol activity equivalents/i],
    ['folate', 'Folate', /dietary folate equivalents/i],
    ['niacin', 'Niacin', /milligrams of niacin.*niacin equivalents/i],
    ['vitamin_e', 'Vitamin E', /milligrams of alpha-tocopherol/i],
  ] as const) {
    assert.equal(vocabulary.get(key)?.name, name);
    assert.match(String(vocabulary.get(key)?.description), basis);
  }
});
