import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { HealthHub } from '../src/core.ts';
import { openServiceDatabase } from '../src/db.ts';
import { ingest, type SourceAdapter } from '../src/ingest.ts';
import { amendInput, childObservation, Refusal, requestHash, type ImportItem } from '../src/input.ts';
import { recordTime, resolveTime } from '../src/time.ts';
import { toCanonical, toDisplay } from '../src/units.ts';
import { matchKey, readVocabulary } from '../src/vocabulary.ts';

const base = { zone: 'America/New_York', dayStartHour: 4 };
const instance = new Date('2050-01-02T09:30:00Z');
const exchangeTime = '2000-03-02T09:00:00Z';
const flat = z.record(z.string(), z.unknown());

function list(response: unknown, key: string) {
  return z.array(flat).parse(flat.parse(response)[key]);
}

function first(response: unknown, key: string) {
  const item = list(response, key)[0];
  assert.ok(item, `empty list ${key}`);
  return item;
}

function id(row: Record<string, unknown>) {
  return z.int().parse(row.id);
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-write-'));
  const home = join(root, 'data');
  const env = { ...process.env, HEALTH_HUB_HOME: home, TZ: 'Asia/Tokyo' };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = spawnSync(process.execPath, ['src/hh.ts', 'init', '--time-zone', 'Etc/UTC'], { env, encoding: 'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);

  const previous = process.env.HEALTH_HUB_HOME;
  process.env.HEALTH_HUB_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HEALTH_HUB_HOME;
    else process.env.HEALTH_HUB_HOME = previous;
  });

  const db = openServiceDatabase();
  t.after(() => db.close());
  return { db, home, env, root, hub: new HealthHub(db, () => instance) };
}

async function stdio(env: NodeJS.ProcessEnv, t: TestContext, preload?: string) {
  const client = new Client({ name: 'health-hub-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...(preload ? ['--import', preload] : []), 'src/server.ts'],
    env: { HEALTH_HUB_HOME: z.string().parse(env.HEALTH_HUB_HOME), TZ: 'Asia/Tokyo' },
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>, failure = false) {
  const response = await client.callTool({ name, arguments: args });
  const body = flat.parse(response.structuredContent);
  assert.equal(response.isError ?? false, failure, JSON.stringify(body));
  const output = z.array(z.object({ type: z.literal('text'), text: z.string() })).parse(response.content);
  assert.deepEqual(JSON.parse(z.string().parse(output[0]?.text)), body);
  return body;
}

function measure(value = 64) {
  return { metric: 'weight', at: exchangeTime, value, unit: 'kg', basis: 'self_report' as const };
}

test('zone resolution across 04:00 and now uses the installation or named zone', () => {
  const preceding = recordTime({ start: '2000-03-02T03:59' }, base, instance);
  const following = recordTime({ start: '2000-03-02T04:00' }, base, instance);
  const now = recordTime({ start: 'now', tz: 'Asia/Tokyo' }, base, instance);
  const day = recordTime({ start: '2000-03-02', precision: 'day', nominal: '01:00' }, base, instance);
  assert.equal(preceding.start_utc, '2000-03-02T08:59:00.000Z');
  assert.equal(preceding.tz_assumed, 1);
  assert.equal(preceding.day, '2000-03-01');
  assert.equal(following.day, '2000-03-02');
  assert.equal(now.start_utc, instance.toISOString());
  assert.equal(now.start_offset_min, 540);
  assert.equal(now.tz_assumed, 1);
  assert.equal(day.day, '2000-03-02');
  assert.equal(day.start_utc, '2000-03-02T06:00:00.000Z');
});

test('an event keeps both offsets across an offset change', t => {
  const { hub } = setup(t);
  const event = first(hub.record({ events: [{
    kind: 'sleep', start: '2024-11-03T01:30-04:00', end: '2024-11-03T02:30-05:00', basis: 'device',
  }] }), 'events');
  assert.equal(event.start_offset_min, -240);
  assert.equal(event.end_offset_min, -300);
  assert.equal(event.start_utc, '2024-11-03T05:30:00.000Z');
  assert.equal(event.end_utc, '2024-11-03T07:30:00.000Z');
  assert.equal(event.tz_assumed, 0);
  assert.equal(event.day, '2024-11-02');
});

test('DST folds choose the earlier instant and gaps move forward by their lengths', () => {
  const fold = resolveTime('2024-11-03T01:30', base.zone, instance);
  const gap = resolveTime('2024-03-10T02:30', base.zone, instance);
  const halfHour = resolveTime('2024-10-06T02:15', 'Australia/Lord_Howe', instance);
  assert.equal(new Date(fold.instant).toISOString(), '2024-11-03T05:30:00.000Z');
  assert.equal(fold.offset, -240);
  assert.equal(new Date(gap.instant).toISOString(), '2024-03-10T07:30:00.000Z');
  assert.equal(gap.offset, -240);
  assert.equal(new Date(halfHour.instant).toISOString(), '2024-10-05T15:45:00.000Z');
  assert.equal(halfHour.offset, 660);
});

test('affine conversion applies to a value and its bounds, with inverse display conversion', t => {
  const { hub, db } = setup(t);
  hub.define({ metrics: [{
    key: 'synthetic_index', name: 'Synthetic index', description: '', category: 'lab',
    unit: 'canonical_u', value_type: 'number', daily_reducer: 'last', display_unit: 'printed_u',
    conversions: [{ unit: 'printed_u', factor: 2, offset: 3 }],
  }] });
  const observation = first(hub.record({ observations: [{
    ...measure(2), metric: 'synthetic_index', unit: 'printed_u', ref_low: 1, ref_high: 4,
  }] }), 'observations');
  assert.deepEqual([observation.value, observation.ref_low, observation.ref_high, observation.unit], [7, 5, 11, 'canonical_u']);
  const stored = db.find('observation', { id: id(observation) });
  assert.equal(stored?.value_num, 7);
  assert.equal(stored?.reported_unit, 'printed_u');
  const displayed = first(hub.getRecords({ types: ['observation'] }), 'records');
  assert.deepEqual([displayed.value, displayed.ref_low, displayed.ref_high, displayed.unit], [2, 1, 4, 'printed_u']);
  assert.equal(displayed.reported_unit, 'printed_u');
  hub.amend({ changes: [{ type: 'observation', id: id(observation), set: { value: 3, unit: 'printed_u', reported_value: '3.00', ref_high: 5 } }] });
  const amended = first(hub.getRecords({ types: ['observation'] }), 'records');
  assert.deepEqual([amended.value, amended.ref_low, amended.ref_high, amended.reported_value], [3, 1, 5, '3.00']);
});

test('a value printed as <5 retains its qualifier and verbatim text', t => {
  const { hub, db } = setup(t);
  const observation = first(hub.record({ observations: [{
    metric: 'ＬＤＬ-C', value: 5, unit: 'mg/dL', qualifier: '<', reported_value: '<5', reported_name: 'LDL-C',
    at: exchangeTime, basis: 'lab',
  }] }), 'observations');
  const stored = db.find('observation', { id: id(observation) });
  assert.deepEqual([stored?.value_num, stored?.qualifier, stored?.reported_value, stored?.reported_name],
    [5, '<', '<5', 'LDL-C']);
  const read = first(hub.getRecords({ types: ['observation'] }), 'records');
  assert.deepEqual([read.value, read.qualifier, read.reported_value], [5, '<', '<5']);
});

test('starter vocabulary resolves every printed lab alias through MCP', async t => {
  const starter = readVocabulary(new URL('../vocabulary/starter.json', import.meta.url));
  const lab = starter.metrics.filter(metric => metric.category === 'lab');
  assert.ok(lab.length >= 70 && lab.length <= 90);
  assert.ok(lab.every(metric => metric.value_type === 'number' && metric.daily_reducer === 'last'));
  const { env } = setup(t);
  const client = await stdio(env, t);
  const entries = list(await call(client, 'find_vocabulary', { category: 'lab' }), 'entries');
  assert.deepEqual(entries.map(entry => entry.key).sort(), lab.map(metric => metric.key).sort());

  const aliases = starter.metrics.flatMap(metric => [metric.key.toUpperCase(), ...(metric.aliases ?? []).map(entry =>
    typeof entry === 'string' ? entry : entry.alias)].map(name => ({ name, match: metric.key, category: metric.category })));
  assert.equal(new Set(aliases.map(({ name }) => matchKey(name))).size, aliases.length);
  aliases.push({ name: 'CO₂', match: 'serum_total_co2', category: 'lab' });
  for (const [category, group] of Map.groupBy(aliases, item => item.category)) {
    for (const batch of Map.groupBy(group, (_, i) => Math.floor(i / 100)).values()) {
      const response = await call(client, 'find_vocabulary', { category, names: batch.map(({ name }) => name) });
      assert.deepEqual(list(response, 'names'), batch.map(({ name, match }) => ({ name, match, candidates: [], truncated: false })));
    }
  }
});

test('printed labels shared by labs and nutrients resolve by category or return both candidates through MCP', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const labels = [
    ['Calcium', 'serum_calcium', 'calcium'], ['CALCIUM', 'serum_calcium', 'calcium'],
    ['Sodium', 'serum_sodium', 'sodium'], ['Potassium', 'serum_potassium', 'potassium'],
    ['Iron', 'serum_iron', 'iron'], ['Magnesium', 'serum_magnesium', 'magnesium'],
    ['Phosphorus', 'serum_phosphorus', 'phosphorus'], ['Cholesterol', 'total_cholesterol', 'cholesterol'],
    ['Protein', 'serum_total_protein', 'protein'], ['Vitamin D', 'serum_25_hydroxyvitamin_d', 'vitamin_d'],
    ['Vitamin B12', 'serum_vitamin_b12', 'vitamin_b12'], ['Vitamin B-12', 'serum_vitamin_b12', 'vitamin_b12'],
    ['B12', 'serum_vitamin_b12', 'vitamin_b12'], ['Folate', 'serum_folate', 'folate'],
  ] as const;
  const names = labels.map(([name]) => name);
  for (const [category, index] of [['lab', 1], ['nutrient', 2]] as const) {
    const response = await call(client, 'find_vocabulary', { names, category });
    assert.deepEqual(list(response, 'names'), labels.map(item => ({
      name: item[0], match: item[index], candidates: [], truncated: false,
    })));
  }
  const ambiguous = list(await call(client, 'find_vocabulary', { names }), 'names');
  assert.equal(ambiguous.length, labels.length);
  for (const [i, [name, lab, nutrient]] of labels.entries()) {
    const result = ambiguous[i]!;
    assert.deepEqual([result.name, result.match, result.truncated], [name, null, false]);
    const candidates = list(result, 'candidates');
    assert.equal(candidates.length, 2);
    assert.deepEqual(Object.fromEntries(candidates.map(item => [item.category, item.key])), { lab, nutrient });
  }

  const qualified = await call(client, 'find_vocabulary', { names: ['Serum calcium', 'Dietary calcium', 'vitamin_b12'] });
  assert.deepEqual(list(qualified, 'names').map(item => item.match), ['serum_calcium', 'calcium', 'vitamin_b12']);
  const labOnly = await call(client, 'find_vocabulary', { names: ['Calci'], category: 'lab' });
  const candidates = list(first(labOnly, 'names'), 'candidates');
  assert.ok(candidates.some(item => item.key === 'serum_calcium'));
  assert.ok(candidates.every(item => item.key !== 'calcium'));
});

test('all starter lab unit conversions round-trip and representative inputs store the expected values', t => {
  const { hub, db } = setup(t);
  const starter = readVocabulary(new URL('../vocabulary/starter.json', import.meta.url));
  for (const metric of starter.metrics.filter(item => item.category === 'lab')) {
    const stored = db.find('metric', { key: metric.key });
    assert.ok(stored);
    const rules = metric.conversions ?? [];
    const persisted = db.rows('metric_conversion', { metric_id: id(stored) });
    assert.equal(persisted.length, rules.length);
    for (const { unit, factor, offset } of rules) {
      const rule = persisted.find(row => row.unit === unit);
      assert.deepEqual([rule?.factor, rule?.offset], [factor, offset], `${metric.key}, ${unit}`);
    }
    for (const alternate of new Set([metric.unit, ...rules.map(rule => rule.unit),
      ...(metric.unit === '%' ? ['1'] : metric.unit === '1' ? ['%'] : [])])) {
      for (const amount of [0, 0.25, 123.5]) {
        const canonical = toCanonical(amount, alternate, metric.unit, rules);
        const roundTrip = toDisplay(canonical, metric.unit, alternate, rules);
        assert.ok(Math.abs(roundTrip - amount) <= 1e-12, `${metric.key}, ${alternate}: ${amount} → ${roundTrip}`);
      }
    }
  }

  const cases = [
    ['LDL-C', 2, 'mmol/L', 77.33], ['HDL-C', 1, 'mmol/L', 38.665], ['TG', 1, 'mmol/L', 88.57],
    ['Fasting glucose', 5, 'mmol/L', 90.078], ['HbA1c', 53, 'mmol/mol', 7.00044],
    ['BUN', 5, 'mmol/L', 14.0067], ['Creatinine', 100, 'µmol/L', 1.131182],
    ['Ionized calcium', 2, 'mEq/L', 4.0078], ['Serum magnesium', 2, 'mEq/L', 2.4305],
    ['Inorganic phosphate', 1, 'mmol/L', 3.0974], ['SGPT', 0.5, 'µkat/L', 30],
    ['WBC', 7, '10^9/L', 7], ['RBC', 4.5, '10^12/L', 4.5], ['Neut #', 4000, 'cells/µL', 4],
    ['Neut %', 0.55, '1', 55], ['Hct', 0.45, 'L/L', 45], ['Iron, serum', 10, 'µmol/L', 55.845],
    ['Free T4', 12, 'pmol/L', 0.932244], ['Free testosterone', 10, 'pmol/L', 2.8842],
    ['Vitamin B12, serum', 368.9, 'pmol/L', 500], ['Serum folate', 22.66, 'nmol/L', 10],
    ['25(OH)D', 49.92, 'nmol/L', 20], ['hs-CRP', 0.25, 'mg/dL', 2.5],
  ] as const;
  const observations = list(hub.record({ observations: cases.map(([metric, value, unit]) => ({
    metric, value, unit, at: exchangeTime, basis: 'lab',
  })) }), 'observations');
  assert.equal(observations.length, cases.length);
  for (const [index, [label, , unit, expected]] of cases.entries()) {
    const observation = observations[index];
    assert.ok(observation);
    const row = db.find('observation', { id: id(observation) });
    assert.equal(row?.reported_unit, unit);
    assert.ok(Math.abs(z.number().parse(row?.value_num) - expected) <= 1e-10, label);
  }
  assert.throws(() => hub.record({ observations: [{
    metric: 'Insulin', value: 60, unit: 'pmol/L', at: exchangeTime, basis: 'lab',
  }] }), /No conversion from pmol\/L/);
});

test('request keys replay the first result and refuse different contents', t => {
  const { hub, db } = setup(t);
  const preview = hub.record({ observations: [{ ...measure(), at: 'now' }], request_key: 'request-a', dry_run: true });
  assert.equal(preview.dry_run, true);
  assert.equal(db.rows('request_key').length, 0);
  const first = hub.record({ observations: [{ ...measure(), at: 'now' }], request_key: 'request-a' });
  const replay = hub.record({ request_key: 'request-a', observations: [{ at: 'now', ...{
    value: 64, basis: 'self_report', unit: 'kg', metric: 'weight',
  } }] });
  assert.deepEqual(replay, first);
  assert.throws(() => hub.record({ request_key: 'request-a', observations: [measure(65)] }), /different contents/);
  assert.throws(() => hub.define({ request_key: 'request-a' }), /different contents/);
  assert.equal(db.rows('observation').length, 1);
  assert.equal(db.rows('change_log').length, 1);
});

test('concurrent stdio writers share one committed result for a request key', async t => {
  const { db, env } = setup(t);
  const [left, right] = await Promise.all([stdio(env, t), stdio(env, t)]);
  const args = { observations: [measure()], request_key: 'shared-request' };
  const results = await Promise.all([call(left, 'record', args), call(right, 'record', args)]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(db.rows('observation').length, 1);
  assert.equal(db.rows('change_log').length, 1);
});

test('the live stdio connection enables WAL after restoring a backup image', async t => {
  const root = mkdtempSync(join(tmpdir(), 'health-hub-wal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'data');
  const env = { ...process.env, HEALTH_HUB_HOME: home };
  const hh = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['src/hh.ts', ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const journal = () => {
    const db = new DatabaseSync(join(home, 'health.db'), { readOnly: true });
    try {
      return db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    } finally {
      db.close();
    }
  };
  hh('init', '--time-zone', 'Etc/UTC');
  hh('restore', hh('backup'));
  assert.equal(journal(), 'wal');
  const legacy = new DatabaseSync(join(home, 'health.db'));
  try {
    legacy.exec('PRAGMA journal_mode = DELETE');
  } finally {
    legacy.close();
  }
  assert.equal(journal(), 'delete');
  const client = await stdio(env, t);
  await client.listTools();
  assert.equal(journal(), 'wal');
});

test('a nutrient observation is refused with the whole batch', t => {
  const { hub, db } = setup(t);
  assert.throws(() => hub.record({ observations: [measure(), { ...measure(), metric: 'protein', unit: 'g' }] }),
    /only accepts intake records.*find_vocabulary with category "lab"/);
  assert.equal(db.rows('observation').length, 0);
  assert.equal(db.rows('change_log').length, 0);
});

test('setting time_zone closes the previous profile and controls current offset-less input', t => {
  const { hub } = setup(t);
  const input = { kind: 'profile', body: { key: 'time_zone', value: 'Asia/Tokyo' }, valid_from: '2050-01-02' };
  const response = hub.setContext({ items: [input] });
  assert.equal(first(response, 'closed').valid_to, '2050-01-02');
  assert.equal(first(response, 'items').valid_to, null);
  assert.throws(() => hub.setContext({ items: [{ ...input, valid_to: '2050-01-03' }] }), /without valid_to/);
  const observation = first(hub.record({ observations: [{ ...measure(), at: '2000-03-02T00:15' }] }), 'observations');
  assert.equal(observation.start_offset_min, 540);
  assert.equal(observation.tz_assumed, 1);
  assert.equal(observation.day, '2000-03-01');
});

test('time-zone changes take effect immediately in both directions across the date line', t => {
  const { db } = setup(t);
  const hub = new HealthHub(db, () => new Date('2050-01-02T02:00:00Z'));
  const profile = (zone: string, valid_from?: string) => ({
    kind: 'profile', body: { key: 'time_zone', value: zone }, valid_from,
  });
  const offset = () => first(hub.record({ observations: [{ ...measure(), at: 'now' }] }), 'observations').start_offset_min;
  hub.setContext({ items: [profile('Pacific/Kiritimati')] });
  assert.equal(offset(), 840);
  const west = hub.setContext({ items: [profile('Pacific/Honolulu', '2050-01-01')] });
  assert.equal(first(west, 'closed').valid_to, '2050-01-02');
  assert.equal(first(west, 'items').valid_from, '2050-01-01');
  assert.equal(offset(), -600);
  const east = hub.setContext({ items: [profile('Pacific/Kiritimati', '2050-01-01')] });
  assert.equal(first(east, 'closed').valid_to, '2050-01-01');
  assert.equal(offset(), 840);
  const snapshot = db.rows('context_item');
  for (const date of ['2049-12-30', '2050-01-04']) {
    assert.throws(() => hub.setContext({ items: [profile('Pacific/Honolulu', date)] }), /within one day of today/i);
  }
  assert.deepEqual(db.rows('context_item'), snapshot);
});

test('stable source keys replay the original id after a vocabulary alias is retired', t => {
  const { hub, db } = setup(t);
  const args = { observations: [{ ...measure(), source_key: 'sample-key' }] };
  const recorded = first(hub.record(args), 'observations');
  hub.define({ metrics: [{
    key: 'body_mass', name: 'Body mass', description: 'Measured body mass',
    category: 'body', unit: 'kg', value_type: 'number', daily_reducer: 'last', aliases: [],
  }] });
  const replay = first(hub.record(args), 'observations');
  assert.equal(id(replay), id(recorded));
  assert.equal(db.rows('observation').length, 1);
});

const analytes = z.array(childObservation).length(30).parse(JSON.parse(
  readFileSync(new URL('fixtures/analytes.json', import.meta.url), 'utf8'),
));
const draw = {
  kind: 'lab_draw', start: exchangeTime, basis: 'lab', source_key: 'synthetic-draw-1',
  observations: analytes,
};

test('Exchange B through MCP stdio with 30 analytes', async t => {
  const { db, env } = setup(t);
  const client = await stdio(env, t);
  const listing = await client.listTools();
  assert.deepEqual(listing.tools.map(tool => tool.name).sort(),
    ['amend', 'define', 'find_foods', 'find_vocabulary', 'get_records', 'guide', 'log_intake', 'overview', 'query', 'record', 'save_food', 'set_context']);
  assert.ok(listing.tools.every(tool => tool.outputSchema?.type === 'object' && tool.annotations?.openWorldHint === false));
  const metricLabels = analytes.map(item => item.reported_name);
  const missing = await call(client, 'find_vocabulary', { names: metricLabels });
  assert.equal(list(missing, 'names').filter(item => item.match === null).length, 30);
  await call(client, 'define', { metrics: analytes.map(item => ({
    key: item.metric, name: item.reported_name, description: 'Synthetic fixture metric',
    unit: item.unit, category: 'lab', value_type: 'number', daily_reducer: 'last', aliases: [item.reported_name],
  })) });
  const resolved = await call(client, 'find_vocabulary', { names: metricLabels });
  assert.equal(list(resolved, 'names').filter(item => typeof item.match === 'string').length, 30);
  const data = { ...draw, observations: analytes.map(item => ({ ...item, metric: item.reported_name })) };
  let eventId = 0;
  let analyteIds: number[] = [];

  await t.test('dry_run then commit is all or nothing', async () => {
    const preview = await call(client, 'record', { events: [data], dry_run: true });
    const echoed = list(first(preview, 'events'), 'observations');
    assert.deepEqual(
      echoed.map(row => [row.value, row.ref_low, row.ref_high, row.reported_value, row.reported_unit]),
      analytes.map(row => [row.value, row.ref_low, row.ref_high, row.reported_value, row.unit]),
    );
    assert.equal(db.rows('event').length, 0);
    assert.equal(db.rows('observation').length, 0);
    const changesBefore = db.rows('change_log').length;

    const wrong = data.observations.map((item, index) => index === 29 ? { ...item, unit: 'unknown' } : item);
    const refused = await call(client, 'record', { events: [{ ...data, observations: wrong }], request_key: 'lab-try' }, true);
    assert.match(JSON.stringify(refused.error), /No conversion/);
    assert.equal(db.rows('event').length, 0);
    assert.equal(db.rows('observation').length, 0);
    assert.equal(db.rows('change_log').length, changesBefore);
    assert.equal(db.rows('request_key').length, 0);

    const recorded = await call(client, 'record', { events: [data], request_key: 'lab-try' });
    eventId = id(first(recorded, 'events'));
    analyteIds = list(first(recorded, 'events'), 'observations').map(id).sort((a, b) => a - b);
    assert.equal(db.rows('event').length, 1);
    assert.equal(db.rows('observation').length, 30);
    assert.equal(db.rows('change_log').length, changesBefore + 31);
    const stored = db.rows('observation')[0];
    assert.equal(stored?.day, null);
    assert.equal(stored?.start_utc, null);
    const observed = await call(client, 'get_records', { types: ['observation'], kinds: ['lab_draw'] });
    assert.equal(list(observed, 'records').length, 30);
    assert.equal(first(observed, 'records').start_utc, exchangeTime.replace('Z', '.000Z'));
  });

  await t.test('re-entry by source_key returns the existing draw', async () => {
    const before = db.rows('change_log').length;
    const replayed = await call(client, 'record', { events: [data] });
    assert.equal(id(first(replayed, 'events')), eventId);
    assert.equal(db.rows('event').length, 1);
    assert.equal(db.rows('observation').length, 30);
    assert.equal(db.rows('change_log').length, before);
  });

  await t.test('deleting the draw hides all analytes and restoring brings them back', async () => {
    const checkIds = (result: unknown) => {
      const children = flat.parse(flat.parse(first(result, 'changes').children).observation);
      assert.equal(children.count, 30);
      assert.equal(children.truncated, false);
      assert.deepEqual(z.array(z.number()).parse(children.ids).sort((a, b) => a - b), analyteIds);
    };
    const deleted = await call(client, 'amend', { changes: [{ type: 'event', id: eventId, delete: true }] });
    checkIds(deleted);
    const hidden = await call(client, 'get_records', { types: ['event', 'observation'] });
    assert.equal(list(hidden, 'records').length, 0);
    const archived = await call(client, 'get_records', { types: ['event', 'observation'], include_deleted: true });
    assert.equal(list(archived, 'records').length, 31);
    checkIds(await call(client, 'amend', { changes: [{ type: 'event', id: eventId, restore: true }] }));
    const restored = await call(client, 'get_records', { types: ['observation'] });
    assert.equal(list(restored, 'records').length, 30);
  });
});

test('parent amendments move children and restore only the matching cascade', t => {
  const { hub, db } = setup(t);
  const response = hub.record({ events: [{
    kind: 'sleep', start: exchangeTime, basis: 'device', observations: [
      { metric: 'sleep_score', value: 72 }, { metric: 'sleep_score', value: 73 },
    ],
  }] });
  const event = first(response, 'events');
  const children = list(event, 'observations');
  const firstChild = children[0];
  const secondChild = children[1];
  assert.ok(firstChild && secondChild);
  const eventId = id(event);
  hub.amend({ changes: [{ type: 'observation', id: id(firstChild), delete: true }] });
  const firstTombstone = db.find('observation', { id: id(firstChild) });
  hub.amend({ changes: [{ type: 'event', id: eventId, set: { start: '2000-03-04T12:00Z' } }] });
  assert.equal(first(hub.getRecords({ types: ['observation'] }), 'records').day, '2000-03-04');
  hub.amend({ changes: [{ type: 'event', id: eventId, delete: true }] });
  assert.throws(() => hub.amend({ changes: [{ type: 'observation', id: id(secondChild), restore: true }] }), /parent event/);
  hub.amend({ changes: [{ type: 'event', id: eventId, restore: true }] });
  assert.deepEqual(list(hub.getRecords({ types: ['observation'] }), 'records').map(id), [id(secondChild)]);
  assert.deepEqual(db.find('observation', { id: id(firstChild) }), firstTombstone);
  const changes = list(hub.getRecords({ types: ['change'] }), 'records');
  assert.ok(changes.some(change => change.op === 'restore' && change.table === 'event' && change.row_id === eventId));
});

test('vocabulary collisions are reported and deleted records still fix metric meaning', t => {
  const { hub } = setup(t);
  assert.throws(() => hub.define({ event_kinds: [{ key: 'example_kind', name: 'Example', description: '',
    aliases: ['ＬＤＬ-C'] }] }),
  (error: unknown) => error instanceof Refusal && error.details.match_key === 'ldl-c'
    && /metric "ldl_cholesterol".*event kind "example_kind"/.test(error.message));
  const metric = {
    key: 'example_metric', name: 'Example metric', description: '', unit: 'kg', category: 'body',
    value_type: 'number', daily_reducer: 'last', conversions: [{ unit: 'synthetic', factor: 2, offset: 0 }],
  };
  hub.define({ metrics: [metric] });
  const row = first(hub.record({ observations: [{ ...measure(), metric: metric.key }] }), 'observations');
  hub.amend({ changes: [{ type: 'observation', id: id(row), delete: true }] });
  assert.throws(() => hub.define({ metrics: [{ ...metric, unit: 'g' }] }), /Cannot change unit/);
  assert.throws(() => hub.define({ metrics: [{ ...metric, conversions: [] }] }), /Cannot change or remove/);
  hub.define({ metrics: [{
    ...metric, name: 'Updated name', aliases: ['Example alias'], conversions: [...metric.conversions, { unit: 'synthetic_2', factor: 4 }],
  }] });
  assert.equal(first(hub.findVocabulary({ names: ['ＥＸＡＭＰＬＥ  alias'] }), 'names').match, metric.key);
});

test('pagination preserves a stable order across record types and equal timestamps', t => {
  const { hub } = setup(t);
  hub.record({ observations: [measure(), measure(65)], events: [{ kind: 'workout', start: exchangeTime, basis: 'self_report' }] });
  const request = { types: ['event', 'observation'], limit: 1 };
  const firstPage = hub.getRecords(request);
  assert.equal(firstPage.truncated, true);
  assert.ok(firstPage.next_cursor);
  const second = hub.getRecords({ ...request, cursor: firstPage.next_cursor });
  assert.ok(second.next_cursor);
  const final = hub.getRecords({ ...request, cursor: second.next_cursor });
  assert.equal(final.next_cursor, null);
  assert.deepEqual([first(firstPage, 'records').type, first(second, 'records').type, first(final, 'records').type],
    ['observation', 'observation', 'event']);
  assert.notEqual(id(first(firstPage, 'records')), id(first(second, 'records')));
});

type AdapterEvent = Extract<ImportItem, { type: 'event' }>;
const fakeSource = { key: 'synthetic-device', name: 'Synthetic device' };

function fake(items: ImportItem[]): SourceAdapter {
  return {
    source: fakeSource,
    async *read() { yield* items; },
  };
}

function standalone(key: string, value = 64, at = exchangeTime): ImportItem {
  return { type: 'observation', source_key: key, data: { ...measure(value), at, basis: 'device' } };
}

function child(key: string, value = 70) {
  return { source_key: key, metric: 'sleep_score', value, basis: 'device' as const };
}

function event(
  key: string, observations: NonNullable<AdapterEvent['data']['observations']> = [child('child-a')], start = exchangeTime,
): AdapterEvent {
  return { type: 'event', source_key: key, data: { kind: 'sleep', start, basis: 'device', observations } };
}

function runImport(items: ImportItem[], dry_run = false) {
  const adapter = fake(items);
  return ingest(adapter.source, adapter.read(undefined), { dry_run, vocabulary: adapter.vocabulary });
}

function byKey(hub: HealthHub, key: string) {
  const rows = list(hub.getRecords({ types: ['observation', 'event'], include_deleted: true }), 'records');
  const row = rows.find(row => row.source_key === key);
  assert.ok(row, `missing source_key ${key}`);
  return row;
}

test('ingest a second run leaves source records and history unchanged', async t => {
  const { db } = setup(t);
  const items = [standalone('mass-a'), event('event-a')];
  await runImport(items);
  const before = [db.rows('event'), db.rows('observation'), db.rows('change_log')];
  const report = await runImport(items);
  assert.deepEqual([db.rows('event'), db.rows('observation'), db.rows('change_log')], before);
  assert.equal(report.counts.find(row => row.record_type === 'event')?.unchanged, 1);
  assert.equal(report.counts.find(row => row.record_type === 'observation')?.unchanged, 2);
});

test('ingest updates a source change in place and records its history', async t => {
  const { hub, db } = setup(t);
  await runImport([standalone('mass-a')]);
  const before = byKey(hub, 'mass-a');
  const report = await runImport([standalone('mass-a', 65)]);
  assert.equal(report.counts[0]?.changed, 1);
  const after = byKey(hub, 'mass-a');
  assert.equal(id(after), id(before));
  assert.equal(after.value, 65);
  assert.equal(db.rows('change_log', { op: 'update' }).length, 1);
});

test('ingest keeps a locally edited record and reports it as a conflict', async t => {
  const { hub } = setup(t);
  await runImport([standalone('mass-a')]);
  hub.amend({ changes: [{ type: 'observation', id: id(byKey(hub, 'mass-a')), set: { value: 62, unit: 'kg' } }] });
  const report = await runImport([standalone('mass-a', 65)]);
  assert.equal(report.counts[0]?.conflicts, 1);
  assert.equal(report.conflicts[0]?.source_key, 'mass-a');
  assert.equal(byKey(hub, 'mass-a').value, 62);
});

test('ingest never resurrects a deleted record', async t => {
  const { hub, db } = setup(t);
  await runImport([standalone('mass-a')]);
  hub.amend({ changes: [{ type: 'observation', id: id(byKey(hub, 'mass-a')), delete: true }] });
  const tombstone = byKey(hub, 'mass-a');
  const changes = db.rows('change_log');
  for (const value of [64, 65]) {
    const report = await runImport([standalone('mass-a', value)]);
    assert.equal(report.counts[0]?.skipped_deleted, 1);
    assert.equal(report.counts[0]?.unchanged, 0);
    assert.equal(list(hub.getRecords({ types: ['observation'] }), 'records').length, 0);
    assert.deepEqual(byKey(hub, 'mass-a'), tombstone);
    assert.deepEqual(db.rows('change_log'), changes);
  }
});

test('ingest replaces a child set while preserving a locally edited child', async t => {
  const { hub } = setup(t);
  await runImport([event('event-a', [child('change'), child('remove'), child('keep')])]);
  hub.amend({ changes: [{ type: 'observation', id: id(byKey(hub, 'keep')), set: { value: 91 } }] });
  const report = await runImport([event('event-a', [child('change', 80), child('new', 66)])]);
  assert.equal(byKey(hub, 'change').value, 80);
  assert.equal(byKey(hub, 'new').value, 66);
  assert.equal(byKey(hub, 'keep').value, 91);
  assert.ok(byKey(hub, 'remove').deleted_at);
  const children = report.counts.find(row => row.record_type === 'observation');
  assert.equal(children?.removed, 1);
  assert.equal(children?.conflicts, 0);
  assert.equal(report.conflicts[0]?.source_key, 'keep');
});

test('ingest refuses a re-parented child and rolls back its whole item on every retry', async t => {
  const { db, hub } = setup(t);
  await runImport([event('event-a', [child('owned')]), event('event-b', [child('original')])]);
  const before = db.find('event', { source_key: 'event-b' });
  const attempt = event('event-b', [child('stray'), child('owned', 80)], '2000-03-04T12:00Z');
  for (const items of [[attempt, standalone('independent')], [attempt]]) {
    const report = await runImport(items);
    assert.equal(report.refused[0]?.source_key, 'event-b');
    assert.match(report.refused[0]?.reason ?? '', /different parent/);
    assert.equal(report.counts.find(row => row.record_type === 'observation' && row.day === '2000-03-04')?.refused, 2);
    assert.deepEqual(db.find('event', { source_key: 'event-b' }), before);
    assert.equal(db.find('observation', { source_key: 'stray' }), undefined);
  }
  assert.equal(byKey(hub, 'independent').value, 64);
  assert.equal(byKey(hub, 'owned').event_id, id(byKey(hub, 'event-a')));
});

test('a late invalid child rolls back the parent update, earlier child writes and change log', async t => {
  const { db } = setup(t);
  await runImport([event('event-a')]);
  const before = [db.rows('event'), db.rows('observation'), db.rows('change_log')];
  const input = event('event-a', [child('child-a', 81), { ...child('new'), unit: 'unknown' }]);
  const report = await runImport([input]);
  assert.match(report.refused[0]?.reason ?? '', /No conversion/);
  assert.deepEqual([db.rows('event'), db.rows('observation'), db.rows('change_log')], before);
});

test('ingest reports and persists per-type counts on the fake source logical days', async t => {
  const { db } = setup(t);
  const report = await runImport([
    standalone('mass-a', 64, '2000-03-03T02:00Z'),
    standalone('mass-b', 64, '2000-03-03T04:30Z'),
    event('event-a', [child('score')], '2000-03-03T02:00Z'),
  ]);
  assert.deepEqual(report.counts.map(({ record_type, day, stored }) => [record_type, day, stored]), [
    ['observation', '2000-03-02', 2],
    ['observation', '2000-03-03', 1],
    ['event', '2000-03-02', 1],
  ]);
  assert.deepEqual(db.rows('import_run_day').map(({ run_id, ...count }) => count), report.counts);
});

test('ingest counts malformed times on the null day and continues with the next item', async t => {
  const { db } = setup(t);
  async function* exportRows() {
    yield { type: 'observation', source_key: 'invalid-time', data: { ...measure(), at: 10 } };
    yield standalone('valid-row');
  }
  const report = await ingest(fakeSource, exportRows());
  assert.equal(report.refused[0]?.source_key, 'invalid-time');
  assert.equal(report.counts.find(count => count.day === null)?.refused, 1);
  assert.equal(db.rows('import_run_day', { day: null })[0]?.record_type, 'observation');
  assert.ok(db.find('observation', { source_key: 'valid-row' }));
});

test('ingest dry_run leaves records, vocabulary, run tables and snapshots unchanged', async t => {
  const { db, home } = setup(t);
  const adapter = fake([standalone('mass-a'), event('event-a')]);
  const vocabulary = { event_kinds: [{ key: 'new_kind', name: 'New kind', description: '' }] };
  const saved = readdirSync(join(home, 'backups'));
  const preview = await ingest(adapter.source, adapter.read(undefined), { dry_run: true, vocabulary });
  assert.equal(db.rows('observation').length, 0);
  assert.equal(db.rows('event').length, 0);
  assert.equal(db.rows('import_run').length, 0);
  assert.equal(db.rows('import_run_day').length, 0);
  assert.equal(db.rows('change_log').length, 0);
  assert.equal(db.find('source', { key: fakeSource.key }), undefined);
  assert.equal(db.find('event_kind', { key: 'new_kind' }), undefined);
  assert.deepEqual(readdirSync(join(home, 'backups')), saved);
  const committed = await ingest(adapter.source, adapter.read(undefined), { vocabulary });
  assert.deepEqual(preview, committed);
  assert.ok(readdirSync(join(home, 'backups')).some(name => name.startsWith('pre-import-')));
  assert.ok(db.find('event_kind', { key: 'new_kind' }));
});

test('hh import loads a local adapter module against the gated installation', t => {
  const { db, env, root } = setup(t);
  const module = join(root, 'adapter.mjs');
  writeFileSync(module, `
    export default {
      source: ${JSON.stringify(fakeSource)},
      async *read() { yield ${JSON.stringify(standalone('mass-a'))}; }
    };
  `);
  const result = spawnSync(process.execPath, ['src/hh.ts', 'import', module], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(first(JSON.parse(result.stdout), 'counts').stored, 1);
  assert.ok(db.find('observation', { source_key: 'mass-a' }));
});

function metric(key: string, unit = 'u') {
  return { key, name: key, description: '', category: 'lab', unit, value_type: 'number', daily_reducer: 'last' };
}

async function refuse(client: Client, name: string, input: Record<string, unknown>, message: RegExp) {
  const result = await call(client, name, input, true);
  const error = flat.parse(result.error);
  assert.match(z.string().parse(error.message), message);
  return error;
}

test('define preserves existing effective conversions and refuses nonidentity self-conversions', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const mass = { ...metric('lab_mass', 'kg'), display_unit: 'g' };
  await call(client, 'define', { metrics: [mass] });
  await call(client, 'record', { observations: [{ ...measure(1000), metric: mass.key, unit: 'g' }] });
  const beforeRestatement = db.rows('change_log');
  const conversions = db.rows('metric_conversion');
  await refuse(client, 'define', { metrics: [{ ...mass, conversions: [{ unit: 'g', factor: 0.5 }] }] }, /existing conversion.*g/);
  await call(client, 'define', { metrics: [{ ...mass, conversions: [{ unit: 'g', factor: 0.001 }] }] });
  assert.deepEqual(db.rows('change_log'), beforeRestatement);
  assert.deepEqual(db.rows('metric_conversion'), conversions);
  assert.equal(first(await call(client, 'get_records', { types: ['observation'] }), 'records').value, 1000);

  const custom = { ...metric('custom'), conversions: [{ unit: 'source_unit', factor: 2 }] };
  await call(client, 'define', { metrics: [custom] });
  await call(client, 'record', { observations: [{ ...measure(3), metric: custom.key, unit: 'source_unit' }] });
  await refuse(client, 'define', { metrics: [{ ...custom, conversions: [] }] }, /existing conversion.*source_unit/);
  await refuse(client, 'define', { metrics: [{ ...metric('self'), conversions: [{ unit: 'u', factor: 2 }] }] }, /identity.*u/);
});

test('amending either endpoint preserves the omitted endpoint and rejects a zone alone', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const created = first(await call(client, 'record', { events: [{
    kind: 'sleep', start: '2024-11-03T00:30-04:00', end: '2024-11-03T01:30-05:00', basis: 'device',
    observations: [{ metric: 'sleep_score', value: 75 }],
  }] }), 'events');
  const change = async (set: Record<string, unknown>) =>
    flat.parse(first(await call(client, 'amend', { changes: [{ type: 'event', id: id(created), set }] }), 'changes').after);
  const start = await change({ start: '2024-11-03T00:45', tz: 'America/New_York' });
  assert.deepEqual([start.start_utc, start.end_utc, start.end_offset_min], ['2024-11-03T04:45:00.000Z', '2024-11-03T06:30:00.000Z', -300]);
  const end = await change({ end: '2024-11-03T07:00', tz: 'Etc/UTC' });
  assert.deepEqual([end.start_utc, end.start_offset_min, end.end_utc], ['2024-11-03T04:45:00.000Z', -240, '2024-11-03T07:00:00.000Z']);
  await refuse(client, 'amend', { changes: [{ type: 'event', id: id(created), set: { tz: 'Etc/UTC' } }] }, /Supply.*timestamp/);
  await refuse(client, 'amend', { changes: [{ type: 'event', id: id(created), set: { end: '2024-11-03T04:00Z' } }] }, /End precedes start/);
});

test('init and define both reject negative alias factors and unconvertible display units', async t => {
  const { root, env } = setup(t);
  const client = await stdio(env, t);
  const file = join(root, 'vocabulary.json');
  for (const [index, fields, message] of [
    [0, { aliases: [{ alias: 'negative', input_factor: -1 }] }, /input factor.*positive/i],
    [1, { display_unit: 'unknown_unit' }, /No conversion.*unknown_unit/],
  ] as const) {
    const definition = { ...metric('validation'), ...fields };
    await refuse(client, 'define', { metrics: [definition] }, message);
    writeFileSync(file, JSON.stringify({ metrics: [definition] }));
    const result = spawnSync(process.execPath, ['src/hh.ts', 'init', '--time-zone', 'UTC', '--vocabulary', file],
      { env: { ...env, HEALTH_HUB_HOME: join(root, 'invalid-' + index) }, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  }
});

test('odd closed time-zone history never blocks reads, writes, or note-only edits', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const zone = { kind: 'profile', body: { key: 'time_zone', value: 'Etc/UTC' } };
  const active = first(await call(client, 'set_context', { items: [zone] }), 'items');
  const closed = db.rows('context_item').find(row => row.valid_to !== null);
  assert.ok(closed);
  db.atomic(() => db.update('context_item', id(closed), { valid_from: '2099-03-01', valid_to: '1900-03-01' }));
  const changed = first(await call(client, 'set_context', { items: [{ ...zone, id: id(active), note: 'synthetic note' }] }), 'items');
  assert.deepEqual([changed.id, changed.body, changed.valid_from, changed.valid_to, changed.note],
    [active.id, active.body, active.valid_from, null, 'synthetic note']);
  const correctedHistory = first(await call(client, 'set_context', { items: [{ ...zone, id: id(closed), note: 'historical note' }] }), 'items');
  assert.deepEqual([correctedHistory.valid_from, correctedHistory.valid_to, correctedHistory.note],
    ['2099-03-01', '1900-03-01', 'historical note']);
  await refuse(client, 'set_context', { items: [{ ...zone, id: id(active), valid_from: changed.valid_from, note: 'bad' }] }, /only.*note/i);
  await refuse(client, 'set_context', { items: [{ ...zone, id: id(active), body: { ...zone.body, value: 'Asia/Tokyo' } }] }, /only.*note/i);
  await refuse(client, 'set_context', { items: [{ ...zone, id: id(active), valid_to: '2099-01-01', note: 'bad' }] }, /only.*note/i);
  assert.equal(db.find('context_item', { id: id(active) })?.note, 'synthetic note');
  const now = first(await call(client, 'record', { observations: [{ ...measure(), at: 'now' }] }), 'observations');
  assert.equal(now.start_offset_min, 0);
  assert.ok(list(await call(client, 'get_records', { types: ['change'], from_day: '2000-01-01' }), 'records').length > 0);
});

test('ordinary profile changes still enforce one open item, dates, and an immutable key', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const profile = { kind: 'profile', body: { key: 'synthetic', value: 'first' }, valid_from: '2001-01-02' };
  const firstItem = first(await call(client, 'set_context', { items: [profile] }), 'items');
  const second = await call(client, 'set_context', { items: [{ ...profile, valid_from: '2001-01-03' }] });
  assert.equal(first(second, 'closed').id, firstItem.id);
  assert.equal(first(second, 'closed').valid_to, '2001-01-03');
  const next = id(first(second, 'items'));
  const before = db.rows('context_item');
  await refuse(client, 'set_context', { items: [{ ...profile, id: next, body: { key: 'renamed', value: 'first' } }] }, /profile.*key/i);
  await refuse(client, 'set_context', { items: [{ ...profile, id: next, valid_to: '2001-01-01' }] }, /valid_from.*valid_to/i);
  assert.deepEqual(db.rows('context_item'), before);
});

test('locally editing an event leaves each imported child with an independent outcome', async t => {
  const { env, db, hub } = setup(t);
  const client = await stdio(env, t);
  const original = event('event-a', ['keep', 'change', 'omit', 'dead', 'edited'].map(key => child(key)));
  await runImport([original]);
  await call(client, 'amend', { changes: [
    { type: 'event', id: id(byKey(hub, 'event-a')), set: { note: 'keep local' } },
    { type: 'observation', id: id(byKey(hub, 'dead')), delete: true },
    { type: 'observation', id: id(byKey(hub, 'edited')), set: { value: 91 } },
  ] });
  const report = await runImport([event('event-a', [
    child('keep'), child('change', 80), child('new'), child('dead'), child('edited', 82),
  ], '2000-03-03T12:00Z')]);
  assert.deepEqual(report.counts, [
    { record_type: 'event', day: '2000-03-02', stored: 0, changed: 0, unchanged: 0, removed: 0, conflicts: 1, refused: 0, skipped_deleted: 0 },
    { record_type: 'observation', day: '2000-03-02', stored: 1, changed: 1, unchanged: 1, removed: 1, conflicts: 1, refused: 0, skipped_deleted: 1 },
  ]);
  const lastRun = db.rows('import_run').at(-1);
  assert.deepEqual(db.rows('import_run_day', { run_id: lastRun?.id ?? null }).map(({ run_id, ...row }) => row), report.counts);
  assert.deepEqual(report.conflicts.map(conflict => conflict.source_key), ['event-a', 'edited']);
  assert.equal(byKey(hub, 'event-a').note, 'keep local');
  assert.equal(byKey(hub, 'change').value, 80);
  assert.ok(byKey(hub, 'omit').deleted_at);
  assert.equal(byKey(hub, 'edited').value, 91);
});

test('nested change snapshots and unresolved-name refusals are capped on the wire', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const aliases = Array.from({ length: 110 }, (_, i) => 'Synthetic alias ' + i);
  const definition = { ...metric('synthetic_metric'), aliases,
    conversions: aliases.map((_, i) => ({ unit: 'synthetic_' + i, factor: i + 1 })) };
  await call(client, 'define', { metrics: [definition] });
  await call(client, 'define', { metrics: [{ ...definition, description: 'updated' }] });
  const [stored] = db.rows('change_log', { op: 'update' });
  assert.ok(stored);
  const change = first(await call(client, 'get_records', { types: ['change'], ids: [stored.id] }), 'records');
  for (const side of ['before', 'after'] as const) {
    const clipped = flat.parse(change[side]);
    const full = flat.parse(JSON.parse(z.string().parse(stored[side])));
    for (const key of ['aliases', 'conversions'] as const) {
      assert.equal(z.array(z.unknown()).parse(clipped[key]).length, 100);
      assert.equal(clipped[`${key}_truncated`], true);
      assert.equal(z.array(z.unknown()).parse(full[key]).length, 110);
    }
    assert.equal(change[`${side}_truncated`], true);
  }
  const error = await refuse(client, 'record', { observations: aliases.map((_, i) => ({
    ...measure(), metric: 'missing_' + i,
  })) }, /Unresolved vocabulary names/);
  assert.equal(z.array(z.unknown()).parse(error.unresolved).length, 100);
  assert.equal(error.truncated, true);
});

test('record previews and commits echo entered bounds with their unit beside canonical bounds', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  await call(client, 'define', { metrics: [{ ...metric('probe'), conversions: [{ unit: 'small', factor: 2, offset: 3 }] }] });
  for (const dry_run of [true, false]) {
    const event = first(await call(client, 'record', { dry_run, events: [{
      kind: 'lab_draw', start: exchangeTime, basis: 'lab',
      observations: [{ metric: 'probe', value: 2, unit: 'small', reported_value: '2.00', ref_low: 1, ref_high: 4 }],
    }] }), 'events');
    const result = first(event, 'observations');
    assert.deepEqual([result.value, result.unit, result.ref_low, result.ref_high], [7, 'u', 5, 11]);
    assert.deepEqual([result.reported_value, result.reported_unit, result.reported_ref_low, result.reported_ref_high], ['2.00', 'small', 1, 4]);
    assert.equal(result.reported_ref_unit, 'small');
  }
  const read = first(await call(client, 'get_records', { types: ['observation'] }), 'records');
  assert.equal(Object.hasOwn(read, 'reported_ref_low'), false);
  assert.equal(Object.hasOwn(read, 'reported_ref_unit'), false);
});

test('a preview honours an already committed request key without claiming a new key', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const args = { observations: [measure()], request_key: 'committed' };
  const committed = await call(client, 'record', args);
  assert.deepEqual(await call(client, 'record', { ...args, dry_run: true }), committed);
  const refused = await call(client, 'record', { ...args, observations: [measure(75)], dry_run: true }, true);
  const error = flat.parse(refused.error);
  assert.match(z.string().parse(error.message), /earlier call.*committed.*different contents.*amend/i);
  assert.doesNotMatch(z.string().parse(error.message), /new request key/i);
  assert.deepEqual(error.written_ids, { observation: { ids: [id(first(committed, 'observations'))], count: 1, truncated: false } });
  await call(client, 'record', { ...args, request_key: 'fresh', dry_run: true });
  assert.equal(db.rows('request_key').length, 1);
  assert.equal(db.rows('observation').length, 1);
});

test('a text metric refuses a unit other than its own', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  await call(client, 'define', { metrics: [{ ...metric('lab_text', '1'), value_type: 'text' }] });
  const input = { ...measure(), metric: 'lab_text', value: 'synthetic' };
  await refuse(client, 'record', { observations: [input] }, /Text metric.*unit 1/);
  const result = first(await call(client, 'record', { observations: [{ ...input, unit: '1' }] }), 'observations');
  await refuse(client, 'amend', { changes: [{ type: 'observation', id: id(result), set: { value: 'changed', unit: 'kg' } }] },
    /Text metric.*unit 1/);
});

test('record refuses precision finer than milliseconds', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const record = (at: string) => ({ observations: [{ ...measure(), at }] });
  await refuse(client, 'record', record('2000-03-02T09:00:00.1234Z'), /at most three.*fractional/i);
  assert.equal(first(await call(client, 'record', record('2000-03-02T09:00:00.123Z')), 'observations').start_utc,
    '2000-03-02T09:00:00.123Z');
});

test('record refuses a timestamp whose logical day falls outside years 0001 to 9999', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const record = (at: string) => ({ observations: [{ ...measure(), at }] });
  await refuse(client, 'record', record('0001-01-01T00:30Z'), /logical day.*0001.*9999/);
  const valid = first(await call(client, 'record', record('0001-01-01T04:00:00.123Z')), 'observations');
  assert.equal(valid.day, '0001-01-01');
});

test('a nonfinite display value or bound falls back to a labelled canonical row', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  await call(client, 'define', { metrics: [{
    ...metric('tiny'), display_unit: 'tiny_unit', conversions: [{ unit: 'tiny_unit', factor: 1e-310 }],
  }] });
  await call(client, 'record', { observations: [
    { ...measure(10), metric: 'tiny', unit: 'u', ref_low: 1 },
    { ...measure(0.00001), metric: 'tiny', unit: 'u', ref_high: 10 },
    { ...measure(0.00001), metric: 'tiny', unit: 'u' },
  ] });
  const rows = list(await call(client, 'get_records', { types: ['observation'] }), 'records');
  assert.deepEqual(rows.map(row => row.unit), ['tiny_unit', 'u', 'u']);
  assert.deepEqual([rows[1]?.value, rows[1]?.ref_high, rows[2]?.value, rows[2]?.ref_low], [0.00001, 10, 10, 1]);
});

test('hh import calls read on the stateful adapter instance it was given', t => {
  const { env, root, db } = setup(t);
  const module = join(root, 'adapter.mjs');
  writeFileSync(module, `
    class Source {
      source = ${JSON.stringify(fakeSource)};
      #rows = [${JSON.stringify(standalone('private-state'))}];
      async *read() { yield* this.#rows; }
    }
    export default new Source();
  `);
  const result = spawnSync(process.execPath, ['src/hh.ts', 'import', module], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(db.find('observation', { source_key: 'private-state' }));
});

test('a history call sees one snapshot when vocabulary and an observation are added mid-read', async t => {
  const { env, root } = setup(t);
  const hook = join(root, 'snapshot-hook.mjs');
  const writerCode = `
    import { openServiceDatabase } from './src/db.ts';
    import { HealthHub } from './src/core.ts';
    const db = openServiceDatabase();
    try {
      const hub = new HealthHub(db);
      hub.define({ metrics: [${JSON.stringify(metric('new_metric'))}] });
      hub.record({ observations: [${JSON.stringify({ ...measure(), metric: 'new_metric', unit: 'u' })}] });
    } finally { db.close(); }
  `;
  writeFileSync(hook, `
    import { StatementSync } from 'node:sqlite';
    import { spawnSync } from 'node:child_process';
    const all = StatementSync.prototype.all;
    let once = false;
    StatementSync.prototype.all = function (...args) {
      if (!once && this.sourceSQL.includes('FROM live_observation r')) {
        once = true;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(writerCode)}], { encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.stderr);
      }
      return all.apply(this, args);
    };
  `);
  const client = await stdio(env, t, hook);
  const args = { types: ['observation'] };
  assert.deepEqual(list(await call(client, 'get_records', args), 'records'), []);
  assert.equal(first(await call(client, 'get_records', args), 'records').metric, 'new_metric');
});

test('a stalled adapter leaves MCP writes available in preview and commit mode', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  for (const dry_run of [true, false]) {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    async function* load() {
      yield standalone('first-row');
      ready.resolve();
      await release.promise;
      yield standalone(dry_run ? 'preview-row' : 'committed-row');
    }
    const importing = ingest(fakeSource, load(), { dry_run });
    try {
      await ready.promise;
      const result = await client.callTool({ name: 'record', arguments: { observations: [measure()] } }, undefined, { timeout: 1500 });
      assert.equal(result.isError ?? false, false);
      assert.ok(db.find('observation', { source_id: db.find('source', { key: 'assistant' })?.id ?? null }));
    } finally {
      release.resolve();
      const report = await importing;
      assert.equal(report.counts[0]?.stored, 2);
    }
  }
  assert.equal(db.find('observation', { source_key: 'preview-row' }), undefined);
  assert.ok(db.find('observation', { source_key: 'committed-row' }));
});

test('free JSON refuses __proto__ before conversion can silently drop it', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const poison: unknown = JSON.parse('{"level":[{"__proto__":{"synthetic":true}}]}');
  const input = { kind: 'sleep', start: exchangeTime, basis: 'device' };
  await refuse(client, 'record', { events: [{ ...input, attributes: poison }] }, /Remove.*__proto__/);
  assert.equal(db.rows('event').length, 0);
  const stored = first(await call(client, 'record', { events: [input] }), 'events');
  await refuse(client, 'amend', { changes: [{ type: 'event', id: id(stored), set: { attributes: poison } }] }, /Remove.*__proto__/);
  await refuse(client, 'set_context', { items: [{ kind: 'profile', body: { key: 'synthetic', value: poison } }] }, /Remove.*__proto__/);
});

test('adapter-added meal slots have a change entry in the same run', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const vocabulary = { meal_slots: [{ key: 'synthetic_slot', nominal_local_time: '01:23' }] };
  await ingest(fakeSource, fake([]).read(undefined), { vocabulary });
  const entries = list(await call(client, 'get_records', { types: ['change'] }), 'records');
  const slot = entries.find(row => row.table === 'meal_slot');
  assert.ok(slot);
  assert.deepEqual(slot.after, vocabulary.meal_slots[0]);
});

test('record through MCP applies the caller zone to an offset-less interval and its child', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const result = await call(client, 'record', {
    observations: [{ ...measure(), at: '2024-11-03T00:30', tz: 'America/New_York' }],
    events: [{
      kind: 'sleep', start: '2024-11-03T00:30', end: '2024-11-03T02:30', tz: 'America/New_York', basis: 'device',
      observations: [{ metric: 'sleep_score', value: 75 }],
    }],
  });
  const standalone = first(result, 'observations');
  assert.deepEqual([standalone.start_utc, standalone.start_offset_min], ['2024-11-03T04:30:00.000Z', -240]);
  const event = first(result, 'events');
  for (const row of [event, first(event, 'observations')]) {
    assert.deepEqual([row.start_utc, row.start_offset_min, row.end_utc, row.end_offset_min],
      ['2024-11-03T04:30:00.000Z', -240, '2024-11-03T07:30:00.000Z', -300]);
  }
});

test('an import move counts the updated event and unchanged child on the new day', async t => {
  const { db, hub } = setup(t);
  await runImport([event('move')]);
  const report = await runImport([event('move', [child('child-a')], '2000-03-05T12:00Z')]);
  assert.deepEqual(report.counts.map(row => [row.record_type, row.day, row.changed, row.unchanged]), [
    ['event', '2000-03-05', 1, 0], ['observation', '2000-03-05', 0, 1],
  ]);
  const run = db.rows('import_run').at(-1);
  assert.deepEqual(db.rows('import_run_day', { run_id: run?.id ?? null }).map(({ run_id, ...row }) => row), report.counts);
  assert.equal(byKey(hub, 'child-a').day, '2000-03-05');
});

test('one history page keeps a parent and child on the same day during a concurrent move', async t => {
  const { env, root } = setup(t);
  await runImport([event('move')]);
  const module = join(root, 'move.mjs');
  writeFileSync(module, `
    export default { source: ${JSON.stringify(fakeSource)},
      async *read() { yield ${JSON.stringify(event('move', [child('child-a')], '2000-03-06T12:00Z'))}; }
    };
  `);
  const hook = join(root, 'move-hook.mjs');
  writeFileSync(hook, `
    import { StatementSync } from 'node:sqlite';
    import { spawnSync } from 'node:child_process';
    const all = StatementSync.prototype.all;
    let once = false;
    StatementSync.prototype.all = function (...args) {
      if (!once && this.sourceSQL.includes('FROM live_event r')) {
        once = true;
        const result = spawnSync(process.execPath, ['src/hh.ts', 'import', ${JSON.stringify(module)}], { encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.stderr);
      }
      return all.apply(this, args);
    };
  `);
  const client = await stdio(env, t, hook);
  const args = { types: ['observation', 'event'] };
  assert.deepEqual(list(await call(client, 'get_records', args), 'records').map(row => row.day), ['2000-03-02', '2000-03-02']);
  assert.deepEqual(list(await call(client, 'get_records', args), 'records').map(row => row.day), ['2000-03-06', '2000-03-06']);
});

test('unused metrics replace their unit and conversions, which freeze after a record is written', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const original = { ...metric('editable_metric', 'original_u'), conversions: [{ unit: 'revised_u', factor: 1 }] };
  const revised = { ...original, unit: 'revised_u', conversions: [{ unit: 'original_u', factor: 3 }] };
  await call(client, 'define', { metrics: [original] });
  const noRules = first(await call(client, 'define', { metrics: [{
    ...metric('editable_metric', 'revised_u'),
  }] }), 'entries');
  assert.deepEqual(noRules.conversions, []);
  await call(client, 'define', { metrics: [original] });
  const entry = first(await call(client, 'define', { metrics: [revised] }), 'entries');
  assert.equal(entry.unit, 'revised_u');
  assert.deepEqual(entry.conversions, [{ unit: 'original_u', factor: 3, offset: 0 }]);
  assert.equal(db.rows('metric_conversion', { metric_id: id(entry) }).length, 1);
  const recorded = first(await call(client, 'record', { observations: [{
    ...measure(4), metric: revised.key, unit: 'original_u',
  }] }), 'observations');
  assert.deepEqual([recorded.value, recorded.unit], [12, 'revised_u']);
  await refuse(client, 'define', { metrics: [original] }, /Cannot change unit/);
  await refuse(client, 'define', { metrics: [{ ...revised, conversions: [] }] }, /Cannot change or remove/);
});

test('set_context stores a zone alias in the same runtime spelling as init', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const spelling = new Intl.DateTimeFormat('en', { timeZone: 'Pacific/Kanton' }).resolvedOptions().timeZone;
  const changed = first(await call(client, 'set_context', { items: [
    { kind: 'profile', body: { key: 'time_zone', value: 'Pacific/Kanton' } },
  ] }), 'items');
  assert.deepEqual(changed.body, { key: 'time_zone', value: spelling });
});

test('define refuses __proto__ in codes without changing any vocabulary entries', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const codes: unknown = JSON.parse('{"loinc":"synthetic","__proto__":"synthetic"}');
  await refuse(client, 'define', { metrics: [metric('atomic_definition'), { ...metric('poisoned_definition'), codes }] },
    /Remove.*__proto__/);
  assert.equal(db.find('metric', { key: 'atomic_definition' }), undefined);
  assert.equal(db.find('metric', { key: 'poisoned_definition' }), undefined);
  assert.equal(db.rows('change_log').length, 0);
  const normal = first(await call(client, 'define', { metrics: [{ ...metric('atomic_definition'), codes: { loinc: 'synthetic' } }] }), 'entries');
  assert.deepEqual(normal.codes, { loinc: 'synthetic' });
});

test('an earlier export reconciles children under a conflicted parent and incoming basis wins for source writes', async t => {
  const { env, hub } = setup(t);
  const client = await stdio(env, t);
  const inherited = { source_key: 'stable-inherited', metric: 'sleep_score', value: 81 };
  const original = event('edited-parent', [{ ...inherited, basis: 'estimate' }]);
  await runImport([original]);
  const parent = byKey(hub, 'edited-parent');
  await call(client, 'amend', { changes: [{ type: 'event', id: id(parent), set: { basis: 'self_report', note: 'synthetic edit' } }] });
  const incoming = event('edited-parent', [{ ...inherited, value: 82 }, { ...inherited, source_key: 'temporary-inherited' }]);
  incoming.data.basis = 'lab';
  const changed = await runImport([incoming]);
  assert.deepEqual(changed.counts.map(row => [row.record_type, row.conflicts, row.changed, row.stored]), [
    ['event', 1, 0, 0], ['observation', 0, 1, 1],
  ]);
  assert.deepEqual([byKey(hub, 'stable-inherited').value, byKey(hub, 'stable-inherited').basis], [82, 'lab']);
  assert.equal(byKey(hub, 'temporary-inherited').basis, 'lab');
  const previous = await runImport([original]);
  assert.deepEqual(previous.counts.map(row => [row.record_type, row.unchanged, row.changed, row.removed]), [
    ['event', 1, 0, 0], ['observation', 0, 1, 1],
  ]);
  assert.deepEqual([byKey(hub, 'stable-inherited').value, byKey(hub, 'stable-inherited').basis], [81, 'estimate']);
  assert.equal(byKey(hub, 'edited-parent').basis, 'self_report');
  assert.ok(byKey(hub, 'temporary-inherited').deleted_at);
});

test('replaying a source key returns corrected archive bounds without echoing stale input bounds', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const input = { metric: 'weight', value: 90, unit: 'lb', ref_low: 50, ref_high: 150, source_key: 'synthetic-bound' };
  const args = { observations: [{ ...input, at: exchangeTime, basis: 'lab' }], events: [{
    kind: 'lab_draw', start: exchangeTime, basis: 'lab', source_key: 'synthetic-bound-event',
    observations: [{ ...input, source_key: 'synthetic-bound-child' }],
  }] };
  const initial = await call(client, 'record', args);
  const rows = (reply: typeof initial) => [first(reply, 'observations'), first(first(reply, 'events'), 'observations')];
  const saved = rows(initial);
  assert.deepEqual(saved.map(row => row.reported_ref_low), [50, 50]);
  await call(client, 'amend', { changes: saved.map(row => ({ type: 'observation', id: id(row), set: { ref_low: 55, unit: 'lb' } })) });
  const replayed = rows(await call(client, 'record', { ...args, dry_run: true }));
  assert.deepEqual(replayed.map(id), saved.map(id));
  for (const row of replayed) {
    assert.equal(row.ref_low, 55 * 0.45359237);
    assert.equal(row.unit, 'kg');
    for (const key of ['reported_ref_low', 'reported_ref_high', 'reported_ref_unit']) assert.equal(Object.hasOwn(row, key), false);
  }
});

test('an amended value clears the qualifier unless a replacement is supplied', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const row = first(await call(client, 'record', { observations: [
    { ...measure(5), qualifier: '<', reported_value: '<5' },
  ] }), 'observations');
  const revise = async (set: Record<string, unknown>) => flat.parse(first(await call(client, 'amend', {
    changes: [{ type: 'observation', id: id(row), set }],
  }), 'changes').after);
  assert.equal((await revise({ note: 'synthetic note' })).qualifier, '<');
  const exact = await revise({ value: 6, unit: 'kg', reported_value: '6' });
  assert.deepEqual([exact.value, exact.qualifier, exact.reported_value], [6, null, '6']);
  assert.equal((await revise({ value: 7, unit: 'kg', qualifier: '>' })).qualifier, '>');
});

test('an empty amendment refuses the full batch before writing changes or a receipt', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const rows = list(await call(client, 'record', { observations: [measure(48), measure(49)] }), 'observations');
  const before = db.rows('change_log');
  await refuse(client, 'amend', { request_key: 'empty-amendment',
    changes: [{ type: 'observation', id: id(rows[0]!), set: { value: 50, unit: 'kg' } },
      { type: 'observation', id: id(rows[1]!), set: {} }] }, /amendment.*set.*field/i);
  await refuse(client, 'amend', { request_key: 'empty-list', changes: [] }, /at least one change/i);
  assert.deepEqual(db.rows('change_log'), before);
  assert.equal(db.rows('request_key').length, 0);
  assert.deepEqual(db.rows('observation').map(row => row.value_num), [48, 49]);
});

test('a mismatched request receipt lists bounded IDs for the committed parent and children', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const key = 'bounded-request';
  const recorded = first(await call(client, 'record', { request_key: key, events: [{
    kind: 'sleep', start: exchangeTime, basis: 'device',
    observations: Array.from({ length: 105 }, (_, index) => ({ metric: 'sleep_score', value: index })),
  }] }), 'events');
  const response = await call(client, 'record', { request_key: key, observations: [measure()] }, true);
  const error = flat.parse(response.error);
  assert.deepEqual(error.written_ids, {
    event: { ids: [id(recorded)], count: 1, truncated: false },
    observation: { ids: list(recorded, 'observations').slice(0, 100).map(id), count: 105, truncated: true },
  });
  assert.equal(db.rows('observation').length, 105);
});

test('an import source basis change updates inheriting children without changing explicitly based children', async t => {
  const { hub, db } = setup(t);
  const inherited = { source_key: 'inherited-basis', metric: 'sleep_score', value: 64 };
  const incoming = event('basis-parent', [inherited, { ...inherited, source_key: 'explicit-basis', basis: 'lab' }]);
  await runImport([incoming]);
  const previous = byKey(hub, 'inherited-basis');
  const explicit = byKey(hub, 'explicit-basis');
  incoming.data.basis = 'estimate';
  const report = await runImport([incoming]);
  assert.deepEqual(report.counts.map(row => [row.record_type, row.changed, row.unchanged]),
    [['event', 1, 0], ['observation', 1, 1]]);
  const current = byKey(hub, 'inherited-basis');
  assert.deepEqual([current.id, current.basis, current.value], [previous.id, 'estimate', previous.value]);
  assert.deepEqual(byKey(hub, 'explicit-basis'), explicit);
  assert.ok(db.rows('change_log', { tbl: 'observation', row_id: id(previous), op: 'update' }).length === 1);
});

test('record refuses re-entry of the exact same child under a different parent', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const observation = { metric: 'sleep_score', value: 70, source_key: 'keyed-child' };
  const parent = { kind: 'sleep', start: exchangeTime, basis: 'device', observations: [observation] };
  const original = first(await call(client, 'record', { events: [{ ...parent, source_key: 'first-parent' }] }), 'events');
  const before = db.rows('change_log');
  await refuse(client, 'record', { events: [{ ...parent, source_key: 'second-parent' }] }, /source key keyed-child.*different contents/i);
  assert.deepEqual(db.rows('event').map(row => row.id), [id(original)]);
  assert.deepEqual(db.rows('observation').map(row => row.event_id), [id(original)]);
  assert.deepEqual(db.rows('change_log'), before);
});

test('request-key replay is refused across tools even when the argument hash is identical', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const args = { request_key: 'empty-shape' };
  await call(client, 'record', args);
  const refusal = flat.parse((await call(client, 'define', args, true)).error);
  assert.match(String(refusal.message), /different contents/);
  assert.equal(refusal.committed_tool, 'record');
  assert.deepEqual(db.rows('request_key').map(row => [row.key, row.tool]), [[args.request_key, 'record']]);
  assert.equal(db.rows('change_log').length, 0);
});

test('a same-kind event within two minutes warns without suppressing the write', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const make = (start: string, source_key: string, kind = 'sleep') => ({
    events: [{ kind, start, source_key, basis: 'device' }],
  });
  const firstEvent = first(await call(client, 'record', make('2000-03-02T08:00:00Z', 'warning-first')), 'events');
  const near = await call(client, 'record', make('2000-03-02T08:02:00Z', 'warning-near'));
  const secondEvent = first(near, 'events');
  assert.notEqual(id(firstEvent), id(secondEvent));
  assert.deepEqual(near.warnings, [{ code: 'possible_duplicate', id: id(secondEvent), other_id: id(firstEvent) }]);
  const outside = await call(client, 'record', make('2000-03-02T08:04:00.001Z', 'warning-outside'));
  assert.deepEqual(outside.warnings, []);
  const differentKind = await call(client, 'record', make('2000-03-02T08:02:00Z', 'warning-other-kind', 'workout'));
  assert.deepEqual(differentKind.warnings, []);
  const replay = await call(client, 'record', make('2000-03-02T08:02:00Z', 'warning-near'));
  assert.deepEqual(replay.warnings, []);
  assert.equal(id(first(replay, 'events')), id(secondEvent));
  assert.equal(db.rows('event').length, 4);
});

test('inverted reference bounds refuse a write and a one-sided amendment', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  await refuse(client, 'record', { observations: [measure(), { ...measure(), unit: 'lb', ref_low: 150, ref_high: 50 }] },
    /Lower reference bound exceeds upper reference bound/);
  assert.equal(db.rows('observation').length, 0);
  const row = first(await call(client, 'record', { observations: [{ ...measure(), ref_low: 40, ref_high: 75 }] }), 'observations');
  const before = db.rows('change_log');
  await refuse(client, 'amend', { changes: [{ type: 'observation', id: id(row), set: { ref_low: 80, unit: 'kg' } }] },
    /Lower reference bound exceeds upper reference bound/);
  assert.deepEqual(db.rows('change_log'), before);
  assert.deepEqual(db.rows('observation').map(row => [row.ref_low, row.ref_high]), [[40, 75]]);
});

test('amending a day-precision meal keeps the given day even before the logical day boundary', async t => {
  const { env, db } = setup(t);
  db.atomic(() => db.addMealSlot('synthetic_early_slot', '01:15'));
  const client = await stdio(env, t);
  const event = first(await call(client, 'record', { events: [{
    kind: 'meal', start: '2000-03-02', time_precision: 'day', basis: 'self_report',
    attributes: { slot: 'synthetic_early_slot' },
  }] }), 'events');
  assert.deepEqual([event.day, event.start_utc], ['2000-03-02', '2000-03-02T01:15:00.000Z']);
  const result = first(await call(client, 'amend', { changes: [
    { type: 'event', id: id(event), set: { start: '2000-03-03', tz: 'Etc/UTC' } },
  ] }), 'changes');
  const amended = flat.parse(result.after);
  assert.deepEqual([amended.day, amended.start_utc, amended.start_offset_min, amended.time_precision],
    ['2000-03-03', '2000-03-03T01:15:00.000Z', 0, 'day']);
});

test('a committing import exposes its first thousand rows before the adapter finishes', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  async function* load() {
    for (let index = 0; index < 1000; index++) yield standalone('batch-' + index, index);
    ready.resolve();
    await release.promise;
    yield standalone('batch-remainder', 1000);
  }
  const run = ingest(fakeSource, load());
  try {
    await Promise.race([ready.promise, run.then(() => { throw new Error('Import finished before the adapter was released'); })]);
    const source = db.find('source', { key: fakeSource.key });
    assert.ok(source);
    assert.equal(db.rows('observation', { source_id: id(source) }).length, 1000);
    const last = await call(client, 'get_records', { types: ['observation'], limit: 1 });
    assert.deepEqual([first(last, 'records').source_key, first(last, 'records').value], ['batch-999', 999]);
    assert.equal(db.rows('import_run').at(-1)?.finished_at, null);
  } finally {
    release.resolve();
    const result = await run;
    assert.equal(result.counts[0]?.stored, 1001);
  }
  assert.equal(db.find('observation', { source_key: 'batch-remainder' })?.value_num, 1000);
});

test('amendment times use the current or named zone for new and changed endpoints and now', t => {
  const { hub } = setup(t);
  hub.setContext({ items: [{ kind: 'profile', body: { key: 'time_zone', value: 'America/New_York' } }] });
  const [open, dayOnly, recent] = list(hub.record({ events: [
    { kind: 'sleep', start: '2001-02-02T23:00+09:00', basis: 'device' },
    { kind: 'lab_draw', start: '2001-02-02', time_precision: 'day', tz: 'Asia/Tokyo', basis: 'lab' },
    { kind: 'sleep', start: '2050-01-01T11:00+09:00', end: '2050-01-01T13:00+09:00', basis: 'device' },
  ] }), 'events');
  assert.ok(open && dayOnly && recent);
  const revise = (event: Record<string, unknown>, set: Record<string, unknown>) =>
    flat.parse(first(hub.amend({ changes: [{ type: 'event', id: id(event), set }] }), 'changes').after);
  const withEnd = revise(open, { end: '2001-02-03T07:00' });
  assert.deepEqual([withEnd.start_utc, withEnd.start_offset_min, withEnd.end_utc, withEnd.end_offset_min],
    ['2001-02-02T14:00:00.000Z', 540, '2001-02-03T12:00:00.000Z', -300]);
  const corrected = revise(open, { start: '2001-02-02T23:30', tz: 'Asia/Tokyo' });
  assert.deepEqual([corrected.start_utc, corrected.start_offset_min, corrected.end_utc, corrected.end_offset_min],
    ['2001-02-02T14:30:00.000Z', 540, withEnd.end_utc, -300]);
  const current = revise(open, { start: '2001-02-02T23:45' });
  assert.deepEqual([current.start_utc, current.start_offset_min, current.end_utc, current.end_offset_min],
    ['2001-02-03T04:45:00.000Z', -300, withEnd.end_utc, -300]);
  const changedDay = revise(dayOnly, { start: '2001-02-03' });
  assert.deepEqual([changedDay.day, changedDay.start_utc, changedDay.start_offset_min],
    ['2001-02-03', '2001-02-03T17:00:00.000Z', -300]);
  const namedDay = revise(dayOnly, { start: '2001-02-04', tz: 'Asia/Tokyo' });
  assert.deepEqual([namedDay.day, namedDay.start_utc, namedDay.start_offset_min],
    ['2001-02-04', '2001-02-04T03:00:00.000Z', 540]);
  const finishedNow = revise(recent, { end: 'now' });
  assert.deepEqual([finishedNow.end_utc, finishedNow.end_offset_min], [instance.toISOString(), -300]);
  const namedNow = revise(recent, { end: 'now', tz: 'Asia/Tokyo' });
  assert.deepEqual([namedNow.end_utc, namedNow.end_offset_min], [instance.toISOString(), 540]);
  assert.throws(() => revise(recent, { tz: 'Asia/Tokyo' }), /Supply a timestamp/);
});

test('amending event basis leaves inherited and explicit observation bases and history alone', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const parent = first(await call(client, 'record', { events: [{
    kind: 'sleep', start: exchangeTime, basis: 'device', observations: [
      { metric: 'sleep_score', value: 70 }, { metric: 'sleep_score', value: 72, basis: 'device' },
    ],
  }] }), 'events');
  const ids = list(parent, 'observations').map(id);
  const changed = first(await call(client, 'amend', { request_key: 'basis-parent-only', changes: [
    { type: 'event', id: id(parent), set: { basis: 'estimate' } },
  ] }), 'changes');
  assert.equal(flat.parse(changed.after).basis, 'estimate');
  const observations = list(await call(client, 'get_records', { types: ['observation'], ids }), 'records');
  assert.deepEqual(observations.map(row => row.basis), ['device', 'device']);
  const logs = list(await call(client, 'get_records', { types: ['change'] }), 'records');
  assert.deepEqual(logs.filter(row => row.request_key === 'basis-parent-only').map(row => [row.table, row.row_id]),
    [['event', id(parent)]]);
});

test('import compares effective child basis even when the parent conflicts or its export is unchanged', async t => {
  const { hub, db, env } = setup(t);
  const client = await stdio(env, t);
  const inherited = { source_key: 'effective-inherited', metric: 'sleep_score', value: 81 };
  const explicit = { ...inherited, source_key: 'effective-explicit', basis: 'lab' as const };
  const payload = (basis: 'device' | 'estimate') => {
    const item = event('effective-parent', [inherited, explicit]);
    item.data.basis = basis;
    return item;
  };
  const original = payload('device');
  await runImport([original]);
  const observation = byKey(hub, 'effective-inherited');
  assert.equal((await runImport([original])).counts.find(row => row.record_type === 'observation')?.unchanged, 2);
  const parent = byKey(hub, 'effective-parent');
  await call(client, 'amend', { changes: [{ type: 'event', id: id(parent), set: { note: 'synthetic local edit' } }] });
  const conflict = await runImport([payload('estimate')]);
  assert.equal(conflict.counts.find(row => row.record_type === 'event')?.conflicts, 1);
  assert.deepEqual([byKey(hub, 'effective-inherited').basis, byKey(hub, 'effective-explicit').basis], ['estimate', 'lab']);
  const reset = await runImport([original]);
  assert.deepEqual(reset.counts.map(row => [row.record_type, row.unchanged, row.changed]),
    [['event', 1, 0], ['observation', 1, 1]]);
  assert.deepEqual([byKey(hub, 'effective-inherited').basis, byKey(hub, 'effective-explicit').basis], ['device', 'lab']);
  assert.equal(byKey(hub, 'effective-parent').note, 'synthetic local edit');
  const stored = db.find('observation', { id: id(observation) });
  assert.equal(flat.parse(JSON.parse(String(stored?.content_hash))).basis, 'device');
});

test('time-zone dates accept the logical day and one calendar day on either side of today', t => {
  const { db } = setup(t);
  const hub = new HealthHub(db, () => new Date('2050-01-02T01:30:00Z'));
  // At this instant it is January 2 in UTC and January 1 in New York.
  for (const valid_from of ['2049-12-31', '2050-01-03']) {
    const preview = hub.setContext({ dry_run: true, items: [{
      kind: 'profile', body: { key: 'time_zone', value: 'America/New_York' }, valid_from,
    }] });
    assert.equal(first(preview, 'items').valid_from, valid_from);
  }
  const profile = (valid_from: string) => ({ kind: 'profile', body: { key: 'time_zone', value: 'Europe/Paris' }, valid_from });
  const changed = first(hub.setContext({ items: [profile('2050-01-01')] }), 'items');
  assert.equal(changed.valid_from, '2050-01-01');
  const now = first(hub.record({ observations: [{ ...measure(), at: 'now' }] }), 'observations');
  assert.deepEqual([now.start_offset_min, now.day], [60, '2050-01-01']);
  assert.equal(first(hub.setContext({ items: [profile('2050-01-03')] }), 'items').valid_from, '2050-01-03');
  const before = db.rows('context_item');
  for (const date of ['2049-12-31', '2050-01-04']) {
    assert.throws(() => hub.setContext({ items: [profile(date)] }), /within one day of today/);
  }
  assert.deepEqual(db.rows('context_item'), before);
});

test('committed request keys precede validation and replay an older empty amendment receipt', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const tool = (await client.listTools()).tools.find(item => item.name === 'amend');
  assert.deepEqual(tool?.inputSchema, z.toJSONSchema(amendInput, { io: 'input', target: 'draft-7' }));
  const args = { changes: [], request_key: 'historic-empty' };
  const historic = { changes: [], truncated: false, dry_run: false };
  db.atomic(() => db.add('request_key', { key: args.request_key, tool: 'amend',
    request_sha256: requestHash({ changes: [] }), response: JSON.stringify(historic), created_at: exchangeTime,
  }));
  assert.deepEqual(await call(client, 'amend', args), historic);
  assert.deepEqual(await call(client, 'amend', { ...args, dry_run: true }), historic);
  const recorded = first(await call(client, 'record', { request_key: 'committed-observation', observations: [measure()] }), 'observations');
  const expected = { observation: { ids: [id(recorded)], count: 1, truncated: false } };
  for (const changes of [[], 'invalid payload']) {
    const error = flat.parse((await call(client, 'amend', { changes, request_key: 'committed-observation' }, true)).error);
    assert.equal(error.committed_tool, 'record');
    assert.deepEqual(error.written_ids, expected);
  }
  const sameTool = flat.parse((await call(client, 'amend', { ...args, changes: 'invalid payload' }, true)).error);
  assert.equal(sameTool.committed_tool, 'amend');
  assert.deepEqual(sameTool.written_ids, {});
  const fresh = await client.callTool({ name: 'amend', arguments: { changes: 'invalid payload', request_key: 'unused' } });
  assert.equal(fresh.isError, true);
  assert.equal(fresh.structuredContent, undefined);
  assert.deepEqual(fresh.content, [{
    type: 'text',
    text: 'Input validation error: Invalid arguments for tool amend: Invalid input: expected array, received string at changes',
  }]);
  assert.equal(db.rows('request_key').length, 2);
  assert.equal(db.rows('change_log').length, 1);
});

test('a by-id zone edit needs a note and cannot change its zone even when it supplies one', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const current = first(await call(client, 'get_records', { types: ['context'] }), 'records');
  const original = { kind: 'profile', id: id(current), body: flat.parse(current.body) };
  const before = db.rows('context_item');
  await refuse(client, 'set_context', { items: [original] }, /only its note/);
  await refuse(client, 'set_context', { items: [{
    ...original, note: 'synthetic note', body: { key: 'time_zone', value: 'Asia/Tokyo' },
  }] }, /only its note/);
  assert.deepEqual(db.rows('context_item'), before);
  const updated = first(await call(client, 'set_context', { items: [{ ...original, note: 'synthetic note' }] }), 'items');
  assert.deepEqual([updated.id, updated.body, updated.valid_from, updated.valid_to, updated.note],
    [current.id, current.body, current.valid_from, current.valid_to, 'synthetic note']);
});

test('an unused metric keeps omitted conversions when its canonical unit stays the same', async t => {
  const { env } = setup(t);
  const client = await stdio(env, t);
  const definition = metric('same_unit_probe', 'canonical_u');
  await call(client, 'define', { metrics: [{ ...definition, conversions: [{ unit: 'source_u', factor: 3 }] }] });
  const updated = first(await call(client, 'define', { metrics: [{ ...definition, name: 'Synthetic updated name' }] }), 'entries');
  assert.deepEqual(updated.conversions, [{ unit: 'source_u', factor: 3, offset: 0 }]);
  const observation = first(await call(client, 'record', { observations: [{
    ...measure(4), metric: definition.key, unit: 'source_u',
  }] }), 'observations');
  assert.deepEqual([observation.value, observation.unit], [12, 'canonical_u']);
});

test('a receipt conflict returns one ID when the committed call amended it twice', async t => {
  const { env, db } = setup(t);
  const client = await stdio(env, t);
  const record = first(await call(client, 'record', { observations: [measure()] }), 'observations');
  const changes = [65, 66].map(value => ({ type: 'observation', id: id(record), set: { value, unit: 'kg' } }));
  const args = { request_key: 'two-edits', changes };
  await call(client, 'amend', args);
  const report = flat.parse((await call(client, 'record', { request_key: args.request_key }, true)).error);
  assert.equal(report.committed_tool, 'amend');
  assert.deepEqual(report.written_ids, { observation: { ids: [id(record)], count: 1, truncated: false } });
  assert.equal(db.rows('change_log', { request_key: args.request_key }).length, 2);
});
