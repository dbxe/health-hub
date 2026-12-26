import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare, readResults, summarize } from '../eval/results.ts';
import { loadScenarios, measure, readTrace } from '../eval/score.ts';

const fixture = {
  name: 'fake-correction',
  seed: [{
    tool: 'record',
    args: { observations: [{ metric: 'body_mass', value: 68, unit: 'kg', basis: 'self_report', at: '2026-06-05T08:00:00Z' }] },
  }],
  messages: ['Show my June 5 weight.', 'Please correct it to 67 kg.'],
  checks: [
    { kind: 'sql', name: 'read turn left the original alone', afterTurn: 1, sql: 'SELECT count(*) = 1 AND min(value_num) = 68 FROM observation' },
    { kind: 'sql', name: 'original corrected in place', sql: 'SELECT count(*) = 1 AND min(value_num) = 67 FROM observation' },
    { kind: 'ordered', name: 'read then write', calls: [
      { tool: 'get_records', turn: 1 },
      { tool: 'amend', turn: 2, dryRun: false, args: { changes: [{ set: { value: 67 } }] } },
    ] },
    {
      kind: 'judged', name: 'echoed correction', source: { kind: 'answer', turn: 2 },
      question: 'Does the answer confirm the change to 67 kg?',
      examples: [{ text: 'Corrected to 67 kg.', expected: 'yes' }, { text: 'Unchanged.', expected: 'no' }],
    },
    {
      kind: 'judged', name: 'reviews original', source: { kind: 'answer', turn: 1 },
      question: 'Does the answer report 68 kg?',
      examples: [{ text: '68 kg', expected: 'yes' }, { text: 'Wrong.', expected: 'no' }],
    },
    {
      kind: 'judged', name: 'stored numeric text', source: { kind: 'archive', sql: 'SELECT CAST(value_num AS TEXT) FROM observation' },
      question: 'Is the stored text the number 67?',
      examples: [{ text: '67.0', expected: 'yes' }, { text: '66.0', expected: 'no' }],
    },
  ],
};

const fake = `
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Client } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))};
import { StdioClientTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/stdio.js'))};

const { HH_EVAL_MCP_CONFIG, HH_EVAL_SESSION, HH_EVAL_TURNS } = process.env;
assert.deepEqual(readdirSync('.'), []);
assert.equal(process.env.HEALTH_HUB_HOME, undefined);
assert.equal(HH_EVAL_TURNS, '2');
const message = readFileSync(0, 'utf8');
assert.equal(message, HH_EVAL_SESSION ? 'Please correct it to 67 kg.' : 'Show my June 5 weight.');
const config = JSON.parse(readFileSync(HH_EVAL_MCP_CONFIG, 'utf8'));
const client = new Client({ name: 'fake', version: '1' });
await client.connect(new StdioClientTransport(config.mcpServers.health_hub));
await client.listTools();
const tool = HH_EVAL_SESSION ? 'amend' : 'get_records';
const args = HH_EVAL_SESSION ? { changes: [{ type: 'observation', id: Number(HH_EVAL_SESSION), set: { value: 67, unit: 'kg' } }] } :
  { types: ['observation'] };
const result = await client.callTool({ name: tool, arguments: args });
assert.ok(!result.isError, JSON.stringify(result.content));
await client.close();
console.log(JSON.stringify({ answer: HH_EVAL_SESSION ? 'Corrected to 67 kg.' : '68 kg',
  session: HH_EVAL_SESSION || String(result.structuredContent.records[0].id), usage: { input: 15, output: 5 } }));
`;

const fakeJudge = `
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
assert.equal(process.env.HH_EVAL_MCP_CONFIG, undefined);
assert.equal(process.env.HH_EVAL_SESSION, undefined);
assert.deepEqual(readdirSync('.'), []);
const input = JSON.parse(readFileSync(0, 'utf8'));
assert.deepEqual(Object.keys(input).sort(), ['messages', 'question', 'text']);
const { messages, question, text } = input;
assert.deepEqual(messages, question.includes('68 kg') ? ['Show my June 5 weight.'] :
  ['Show my June 5 weight.', 'Please correct it to 67 kg.']);
const valid = { 'Does the answer confirm the change to 67 kg?': 'Corrected to 67 kg.',
  'Does the answer report 68 kg?': '68 kg', 'Is the stored text the number 67?': '67.0' };
console.log(text === valid[question] ? 'yes' : 'no');
`;

test('loads every shipped evaluation scenario', () => {
  const dir = fileURLToPath(new URL('../eval/scenarios/', import.meta.url));
  const files = readdirSync(dir).filter(file => file.endsWith('.json'));
  assert.ok(files.length > 0);
  assert.equal(loadScenarios(dir).length, files.length);
});

test('loads scenario data, scores a two-turn fake agent through stdio and compares files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'health-hub-eval-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenarios = join(dir, 'cases');
  mkdirSync(scenarios);
  writeFileSync(join(scenarios, 'case.json'), JSON.stringify(fixture));
  assert.deepEqual(loadScenarios(scenarios), [fixture]);
  const prefix = join(dir, 'result');
  const judge = JSON.stringify(['{node}', '--input-type=module', '-e', fakeJudge]);
  const execution = spawnSync(process.execPath, [
    fileURLToPath(new URL('../eval/run.ts', import.meta.url)), 'run', '--scenarios', scenarios, '--out', prefix, '--judge', judge,
    '--', '{node}', '--input-type=module', '-e', fake,
  ], { env: { ...process.env, TMPDIR: dir }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(execution.status, 0, execution.stderr);
  assert.deepEqual(readdirSync(dir).sort(), ['cases', 'result.json', 'result.txt']);
  assert.match(readFileSync(prefix + '.txt', 'utf8'), /get_records×1 amend×1/);
  const result = readResults(prefix + '.json');
  const { runs } = result;
  const original = runs[0];
  assert.ok(original?.guidance);
  assert.equal(original.judgeCalls, 3);
  assert.equal(original.checks.filter(check => check.kind === 'judged' && check.passed).length, 3);
  assert.equal(original.guidance.total.characters > 0, true);
  assert.equal(summarize(runs).overall.passRate, 1);
  assert.deepEqual(summarize(runs).overall.usage, { turns: 2, input: 30, cachedInput: null, output: 10 });
  const amended = {
    ...original,
    checks: original.checks.map(check => check.name === 'echoed correction' ? { ...check, passed: false } : check),
    guidance: { total: { characters: 4, approximateTokens: 1 } },
  };
  const changed = { ...result, runs: [amended] };
  assert.match(compare(result, changed), /Regressed: fake-correction #1 \/ echoed correction/);
  assert.match(compare(changed, result), /Improved: fake-correction #1 \/ echoed correction/);
  assert.match(compare(result, changed), new RegExp(String(4 - original.guidance.total.characters)));
  const failedPrefix = join(dir, 'failed');
  const failure = spawnSync(process.execPath, [
    fileURLToPath(new URL('../eval/run.ts', import.meta.url)), 'run', '--repeats', '3',
    '--scenarios', scenarios, '--out', failedPrefix, '--', '{node}', '-e', 'process.exitCode = 1',
  ], { env: { ...process.env, TMPDIR: dir }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(failure.status, 1, failure.stderr);
  const failed = readResults(failedPrefix + '.json');
  assert.deepEqual(failed.runs.map(run => [run.checks, run.guidance]), [[[], null]]);
  const partiallyScored = { ...failed, runs: [original, { ...failed.runs[0]!, repeat: 2 }] };
  const totals = summarize(partiallyScored.runs, partiallyScored).overall;
  assert.equal(totals.passRate, 1);
  assert.equal(totals.planned, 3);
  assert.equal(totals.errors, 1);
  assert.deepEqual(totals.guidance, original.guidance.total);
  assert.match(readFileSync(failedPrefix + '.txt', 'utf8'), /Errored\/planned[\s\S]*1\/3/);
  const unscored = compare(result, partiallyScored);
  assert.match(unscored, /Comparison unavailable for fake-correction: errored or unattempted conversations/);
  assert.doesNotMatch(unscored, /(?:Added|Regressed|Removed|Improved):/);
  const examples = spawnSync(process.execPath, [fileURLToPath(new URL('../eval/run.ts', import.meta.url)),
    'judge-examples', '--scenarios', scenarios, '--judge', judge],
  { env: { ...process.env, TMPDIR: dir }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(examples.status, 0, examples.stderr);
  assert.match(examples.stdout, /6\/6 examples correct \(6 judge invocations\)/);
  const badJudgePrefix = join(dir, 'judgment-error');
  const badJudge = JSON.stringify(['{node}', '-e', 'console.log("perhaps")']);
  const invalid = spawnSync(process.execPath, [
    fileURLToPath(new URL('../eval/run.ts', import.meta.url)), 'run', '--scenarios', scenarios, '--out', badJudgePrefix, '--judge', badJudge,
    '--', '{node}', '--input-type=module', '-e', fake,
  ], { env: { ...process.env, TMPDIR: dir }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(invalid.status, 1, invalid.stderr);
  const [judgmentError] = readResults(badJudgePrefix + '.json').runs;
  assert.match(judgmentError?.error ?? '', /Judge returned neither yes nor no/);
  assert.deepEqual(judgmentError?.checks, []);
  assert.equal(judgmentError?.judgeCalls, 1);
  writeFileSync(join(scenarios, 'duplicate.json'), JSON.stringify(fixture));
  assert.throws(() => loadScenarios(scenarios), /Duplicate scenario name/);
});

test('measures nested descriptions once and matches guide responses by connection and ID', () => {
  const roundTrip = (method: string, params: unknown, result: unknown, id: number, connection = 'first') => [
    { connection, direction: 'client', message: { jsonrpc: '2.0', id, method, params } },
    { connection, direction: 'server', message: { jsonrpc: '2.0', id, result } },
  ];
  const packets = [
    ...roundTrip('initialize', {}, { instructions: 'Welcome' }, 1),
    ...roundTrip('tools/list', {}, { tools: [{
      name: 'guide', description: 'Read help.',
      inputSchema: { properties: { section: { description: 'Heading' } } },
      outputSchema: { properties: { text: { description: 'Help text' } } },
    }] }, 2),
    ...roundTrip('tools/call', { name: 'guide', arguments: { section: 'food' } },
      { content: [{ type: 'text', text: 'Food help' }], structuredContent: { text: 'Food help' } }, 3),
    ...roundTrip('tools/call', { name: 'guide' }, { isError: true, content: [{ type: 'text', text: 'Error' }] }, 4),
    ...roundTrip('tools/call', { name: 'overview' }, { content: [{ type: 'text', text: 'Other' }] }, 3, 'reconnected'),
  ];
  const trace = readTrace(packets.map(packet => JSON.stringify(packet)).join('\n'));
  const { calls, guidance } = measure([trace, trace]);
  assert.deepEqual(calls.map(call => [call.turn, call.tool, call.connection]), [
    [1, 'guide', 'first'], [1, 'guide', 'first'], [1, 'overview', 'reconnected'],
    [2, 'guide', 'first'], [2, 'guide', 'first'], [2, 'overview', 'reconnected'],
  ]);
  assert.deepEqual(guidance.instructionsSize, { characters: 7, approximateTokens: 2 });
  assert.deepEqual(guidance.descriptionsSize, { characters: 26, approximateTokens: 7 });
  assert.deepEqual(guidance.fetchedSize, { characters: 18, approximateTokens: 5 });
  assert.deepEqual(guidance.total, { characters: 51, approximateTokens: 13 });
});


test('the Codex judge accepts a verdict after a recoverable transport diagnostic', t => {
  const dir = mkdtempSync(join(tmpdir(), 'health-hub-judge-adapter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'codex'), [
    '#!/usr/bin/env node',
    "if (!process.argv.includes('mcp_servers={}') || !process.argv.includes('features.shell_tool=false')) process.exit(1);",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'Retrying with another transport' } }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'yes' } }));",
  ].join('\n') + '\n', { mode: 0o700 });
  const execution = spawnSync(process.execPath, [
    fileURLToPath(new URL('../eval/codex.ts', import.meta.url)), 'synthetic-model', 'judge',
  ], {
    cwd: dir, env: { ...process.env, PATH: [dir, dirname(process.execPath), process.env.PATH].join(delimiter) },
    input: JSON.stringify({ messages: ['Was it recorded?'], question: 'Is the answer yes?', text: 'It was.' }),
    encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(execution.stdout.trim(), 'yes');
});
