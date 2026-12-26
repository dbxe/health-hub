import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { reply, type JudgeInput, type Reply, type Scenario } from './protocol.ts';
import { checkScenario, judgmentInput, loadScenarios, measure, readTrace, sqlCheck, storedText } from './score.ts';
import { compare, readResults, render, summarize, type Run } from './results.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = (name: string) => join(root, 'src', name + '.ts');
const tap = fileURLToPath(new URL('tap.ts', import.meta.url));

async function seed(entry: Scenario, archive: string) {
  const env = { HEALTH_HUB_HOME: archive, PATH: process.env.PATH ?? '' };
  const init = spawnSync(process.execPath, [src('hh'), 'init', '--time-zone', 'Etc/UTC', '--day-start-hour', '4'],
    { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  if (init.status !== 0) throw new Error(init.stderr.trim() || String(init.error ?? 'Could not initialize archive'));
  if (!entry.seed.length) return;
  const transport = new StdioClientTransport({
    command: process.execPath, args: [src('server')], cwd: root, env, stderr: 'pipe',
  });
  const client = new Client({ name: 'health-hub-eval-fixture', version: '1' });
  try {
    await client.connect(transport);
    for (const { tool, args } of entry.seed) {
      const result = await client.callTool({ name: tool, arguments: args });
      if (result.isError) throw new Error(`Fixture ${tool}: ${JSON.stringify(result.content)}`);
    }
  } finally {
    await client.close();
  }
}

async function runCommand(command: string[], message: string, cwd: string, role: 'Agent' | 'Judge', extraEnv: NodeJS.ProcessEnv = {}) {
  const [executable, ...args] = command;
  if (!executable) throw new Error(`Missing ${role.toLowerCase()} command`);
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'HOME', 'USERPROFILE', 'LOGNAME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'CODEX_HOME']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const grouped = process.platform !== 'win32';
  const child = spawn(executable, args, {
    cwd, detached: grouped,
    env: { ...env, ...extraEnv },
    stdio: 'pipe',
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.setEncoding('utf8').on('data', chunk => stdout.push(chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => stderr.push(chunk));
  child.stdin.on('error', () => { /* Exit handling reports early agent failures. */ });
  child.stdin.end(message);
  let expired = false;
  const timeout = setTimeout(() => {
    expired = true;
    try {
      if (child.pid && grouped) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  }, 180_000);
  try {
    const status = await new Promise<number | null>((done, fail) => {
      child.once('error', fail);
      child.once('close', done);
    });
    if (expired) throw new Error(`${role} exceeded the three-minute timeout`);
    if (status !== 0) throw new Error(`${role} exited ${status}: ${stderr.join('').trim().slice(-3000)}`);
    return stdout.join('');
  } finally {
    clearTimeout(timeout);
  }
}

async function judge(command: string[], input: JudgeInput, cwd: string): Promise<boolean> {
  const verdict = (await runCommand(command, JSON.stringify(input), cwd, 'Judge')).trim().toLowerCase();
  if (verdict === 'yes') return true;
  if (verdict === 'no') return false;
  throw new Error(`Judge returned neither yes nor no: ${verdict.slice(0, 120)}`);
}

async function run(entry: Scenario, repeat: number, command: string[], judgeCommand: string[], guide: string): Promise<Run> {
  const start = performance.now();
  const dir = mkdtempSync(join(tmpdir(), 'health-hub-eval-'));
  const archive = join(dir, 'archive');
  const db = join(archive, 'health.db');
  const cwd = join(dir, 'agent');
  const config = join(dir, 'mcp.json');
  const turns: Reply[] = [];
  const traces: ReturnType<typeof readTrace>[] = [];
  const checkpoints = new Map<string, boolean>();
  let error: string | undefined;
  let judgeCalls = 0;
  try {
    mkdirSync(cwd);
    await seed(entry, archive);
    for (const [index, message] of entry.messages.entries()) {
      const trace = join(dir, `turn-${index + 1}.ndjson`);
      writeFileSync(trace, '', { mode: 0o600 });
      writeFileSync(config, JSON.stringify({
        mcpServers: { health_hub: { command: process.execPath, args: [tap, archive, trace] } },
      }), { mode: 0o600 });
      const session = turns.at(-1)?.session;
      if (index && !session) throw new Error('Agent did not return a session for the next message');
      try {
        turns.push(reply.parse(JSON.parse(await runCommand(command, message, cwd, 'Agent', {
          HH_EVAL_MCP_CONFIG: config, HH_EVAL_SESSION: session ?? '', HH_EVAL_TURNS: String(entry.messages.length),
        }))));
      } finally {
        traces.push(readTrace(readFileSync(trace, 'utf8')));
      }
      for (const check of entry.checks) {
        if (check.kind === 'sql' && check.afterTurn === index + 1) checkpoints.set(check.name, sqlCheck(db, check.sql));
      }
    }
    if (!traces.some(trace => trace.some(packet => packet.direction === 'client' && packet.message.method === 'tools/list'))) {
      throw new Error('Agent did not list the MCP server tools');
    }
    const { calls, guidance } = measure(traces, guide);
    const checks = await checkScenario(entry, calls,
      check => check.afterTurn === undefined ? sqlCheck(db, check.sql) : checkpoints.get(check.name) ?? false,
      async check => {
        const text = check.source.kind === 'answer' ? turns[check.source.turn - 1]?.answer ?? null : storedText(db, check.source.sql);
        judgeCalls++;
        try {
          return await judge(judgeCommand, judgmentInput(entry, check, text), cwd);
        } catch (failure) {
          throw new Error(`${check.name}: ${String(failure)}`);
        }
      });
    return evaluated(checks, calls, guidance);
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
    const { calls } = measure(traces, guide);
    return evaluated([], calls, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  function evaluated(checks: Run['checks'], calls: Run['calls'], guidance: Run['guidance']): Run {
    const counts = new Map<string, number>();
    for (const call of calls) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
    return { scenario: entry.name, repeat, durationMs: Math.round(performance.now() - start),
      checks, calls, callCounts: Object.fromEntries(counts), turns, guidance, judgeCalls, error };
  }
}

function positive(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
}

function commandFrom(template: string[]): string[] {
  return template.map(arg => arg === '{node}' ? process.execPath : arg.replaceAll('{root}', root.replace(/\/$/, '')));
}

async function runExamples(entries: Scenario[], command: string[], jobs: number): Promise<void> {
  const examples = entries.flatMap(entry => entry.checks.flatMap(check => check.kind === 'judged'
    ? check.examples.map((example, index) => ({ entry, check, example, index })) : []));
  const cwd = mkdtempSync(join(tmpdir(), 'health-hub-judge-examples-'));
  let next = 0;
  let correct = 0;
  try {
    await Promise.all(Array.from({ length: jobs }, async () => {
      for (let item = examples[next++]; item; item = examples[next++]) {
        const { entry, check, example, index } = item;
        const label = `${entry.name} / ${check.name} #${index + 1}`;
        try {
          const result = await judge(command, judgmentInput(entry, check, example.text), cwd) ? 'yes' : 'no';
          if (result === example.expected) correct++;
          else console.error(`${label}: expected ${example.expected}, got ${result}`);
        } catch (error) {
          console.error(`${label}: ${String(error)}`);
        }
      }
    }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log(`${correct}/${examples.length} examples correct (${examples.length} judge invocations)`);
  if (correct !== examples.length) process.exitCode = 1;
}

async function main(argv: string[]) {
  const [mode, ...args] = argv;
  if (mode === 'compare' && args.length === 2) {
    process.stdout.write(compare(readResults(args[0]!), readResults(args[1]!)));
    return;
  }
  const sep = args.indexOf('--');
  if (mode !== 'judge-examples' && (mode !== 'run' || sep < 0 || !args[sep + 1])) {
    throw new Error('Usage: run [--repeats N] [--jobs N] [--scenario NAME] [--out PREFIX] [--judge JSON_ARGV] -- COMMAND [ARG...]\n' +
      '       judge-examples [--jobs N] [--scenario NAME] [--judge JSON_ARGV]\n       compare BEFORE.json AFTER.json');
  }
  const { values } = parseArgs({ args: mode === 'judge-examples' ? args : args.slice(0, sep), options: {
    repeats: { type: 'string', default: '1' }, jobs: { type: 'string', default: '1' },
    scenarios: { type: 'string', default: join(root, 'eval', 'scenarios') }, scenario: { type: 'string', multiple: true },
    out: { type: 'string', default: 'assistant-eval' }, 'guide-tool': { type: 'string', default: 'guide' },
    judge: { type: 'string', default: '["{node}","{root}/eval/codex.ts","gpt-6.2-sol","judge"]' },
  } });
  const repeats = positive(values.repeats, 'repeats');
  const jobs = positive(values.jobs, 'jobs');
  const scenarios = loadScenarios(resolve(values.scenarios)).filter(entry => !values.scenario || values.scenario.includes(entry.name));
  if (!scenarios.length || values.scenario?.some(name => !scenarios.some(entry => entry.name === name))) {
    throw new Error('No matching scenarios, or an unknown --scenario filter');
  }
  const judgeTemplate = z.tuple([z.string().min(1)], z.string()).parse(JSON.parse(values.judge));
  const judgeCommand = commandFrom(judgeTemplate);
  if (mode === 'judge-examples') {
    await runExamples(scenarios, judgeCommand, jobs);
    return;
  }
  const template = args.slice(sep + 1);
  const command = commandFrom(template);
  const plan = scenarios.flatMap(entry => Array.from({ length: repeats }, (_, index) => ({ entry, repeat: index + 1 })));
  const start = new Date();
  const projectCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  console.error(`Planned ${plan.length} conversations, ${plan.reduce((n, run) => n + run.entry.messages.length, 0)} agent invocations, and up to ${plan.reduce((n, run) => n + run.entry.checks.filter(c => c.kind === 'judged').length, 0)} judge invocations`);
  const runs = new Map<number, Run>();
  let cursor = 0;
  async function next() {
    const index = cursor++;
    const task = plan[index];
    if (!task) return;
    const result = await run(task.entry, task.repeat, command, judgeCommand, values['guide-tool']);
    runs.set(index, result);
    console.error(`${result.scenario} #${result.repeat}: ${result.error ?? `${result.checks.filter(check => check.passed).length}/${result.checks.length} checks`}`);
  }

  await next();
  if (!runs.get(0)?.error) {
    await Promise.all(Array.from({ length: jobs }, async () => {
      while (cursor < plan.length) await next();
    }));
  }
  const ordered = [...runs.entries()].sort(([a], [b]) => a - b).map(([, run]) => run);
  const counts = {
    plannedRuns: plan.length,
    plannedByScenario: Object.fromEntries(scenarios.map(entry => [entry.name, repeats])),
  };
  const result = { version: 1, projectCommit, agent: template, judge: judgeTemplate,
    startedAt: start.toISOString(), durationMs: Date.now() - start.getTime(),
    ...counts, runs: ordered, summary: summarize(ordered, counts) };
  const output = render(ordered, counts);
  writeFileSync(`${values.out}.json`, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(`${values.out}.txt`, output, { mode: 0o600 });
  process.stdout.write(output);
  if (ordered.some(run => run.error)) process.exitCode = 1;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
