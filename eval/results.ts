import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { usage, type Call, type Guidance, type Reply, type Size } from './protocol.ts';

const scoreRow = z.object({ name: z.string(), kind: z.string(), passed: z.boolean() });
const size = z.object({ characters: z.int().nonnegative(), approximateTokens: z.int().nonnegative() });
const summaryRun = z.object({
  scenario: z.string(), repeat: z.int().positive(), durationMs: z.number().nonnegative(),
  error: z.string().optional(), checks: z.array(scoreRow), callCounts: z.record(z.string(), z.int().positive()),
  guidance: z.object({ total: size }).nullable(), turns: z.array(z.object({ usage: usage.optional() })),
  judgeCalls: z.int().nonnegative().optional(),
});
type SummaryRun = z.infer<typeof summaryRun>;
export type Run = Omit<SummaryRun, 'turns' | 'guidance'> & { turns: Reply[]; guidance: Guidance | null; calls: Call[] };
const resultFile = z.object({
  version: z.literal(1), runs: z.array(summaryRun),
  plannedRuns: z.int().nonnegative().optional(),
  plannedByScenario: z.record(z.string(), z.int().nonnegative()).optional(),
});
type ResultFile = z.infer<typeof resultFile>;
type Plan = Pick<ResultFile, 'plannedRuns' | 'plannedByScenario'>;

function addSize(total: Size, next: Size): Size {
  return { characters: total.characters + next.characters, approximateTokens: total.approximateTokens + next.approximateTokens };
}

export function summarize(runs: SummaryRun[], plan: Plan = {}) {
  const names = [...new Set([...Object.keys(plan.plannedByScenario ?? {}), ...runs.map(run => run.scenario)])];
  const totals = (items: SummaryRun[], planned = items.length) => {
    const scored = items.filter(item => item.error === undefined);
    const checks = scored.flatMap(item => item.checks);
    const passed = checks.filter(check => check.passed).length;
    const usage = items.flatMap(item => item.turns.flatMap(turn => turn.usage ?? []));
    return {
      runs: items.length,
      planned,
      errors: items.length - scored.length,
      perfectRuns: scored.filter(item => item.checks.every(check => check.passed)).length,
      judgeCalls: items.reduce((n, item) => n + (item.judgeCalls ?? 0), 0),
      checks: checks.length,
      passed,
      passRate: checks.length ? passed / checks.length : null,
      guidance: scored.reduce((total, item) => item.guidance ? addSize(total, item.guidance.total) : total,
        { characters: 0, approximateTokens: 0 }),
      usage: usage.length ? {
        turns: usage.length,
        input: usage.reduce((sum, turn) => sum + turn.input, 0),
        cachedInput: usage.some(turn => turn.cachedInput !== undefined) ?
          usage.reduce((sum, turn) => sum + (turn.cachedInput ?? 0), 0) : null,
        output: usage.reduce((sum, turn) => sum + turn.output, 0),
      } : null,
    };
  };
  return {
    overall: totals(runs, plan.plannedRuns),
    scenarios: Object.fromEntries(names.map(name => [
      name, totals(runs.filter(run => run.scenario === name), plan.plannedByScenario?.[name]),
    ])),
  };
}

function table(header: string[], rows: string[][]): string {
  const width = header.map((label, i) => Math.max(label.length, ...rows.map(row => row[i]?.length ?? 0)));
  return [header, ...rows].map(row => row.map((cell, i) => cell.padEnd(width[i] ?? 0)).join('  ').trimEnd()).join('\n');
}

export function render(runs: Run[], plan: Plan): string {
  const summary = summarize(runs, plan);
  const entries = [...Object.entries(summary.scenarios), ['Overall', summary.overall] as const];
  const sizes = (size: Size) => `${size.characters}/${size.approximateTokens}`;
  const rows = runs.map(run => [
    run.scenario, String(run.repeat), run.error === undefined ? `${run.checks.filter(check => check.passed).length}/${run.checks.length}` : '-',
    Object.entries(run.callCounts).map(([name, count]) => `${name}×${count}`).join(' ') || '-',
    run.guidance ? sizes(run.guidance.total) : '-', String(run.judgeCalls ?? 0),
    run.error === undefined ? (run.checks.filter(check => !check.passed).map(check => check.name).join(', ') || '-') : `Error: ${run.error}`,
  ]);
  const totals = entries.map(([name, item]) => [
    name, `${item.passed}/${item.checks}`, item.passRate === null ? '-' : `${(100 * item.passRate).toFixed(1)}%`,
    `${item.perfectRuns}/${item.runs - item.errors}`, `${item.errors}/${item.planned}`, sizes(item.guidance), String(item.judgeCalls),
    item.usage ? `${item.usage.input}/${item.usage.output}` : '-',
  ]);
  return table(['Scenario', 'Checks', 'Pass rate', 'Perfect repeats', 'Errored/planned', 'Guidance chars/~tokens', 'Judge calls', 'Agent input/output'], totals) +
    '\n\n' + table(['Scenario', 'Repeat', 'Checks', 'MCP calls', 'Guidance chars/~tokens', 'Judge calls', 'Failed checks or error'], rows) + '\n';
}

export function compare(before: ResultFile, after: ResultFile): string {
  const old = summarize(before.runs, before);
  const next = summarize(after.runs, after);
  const unavailable = (item: typeof old.overall | undefined) => item !== undefined &&
    (item.errors > 0 || item.runs < item.planned);
  const signed = (n: number) => n > 0 ? `+${n}` : String(n);
  const detail = (a: SummaryRun[], b: SummaryRun[]) => {
    const flatten = (items: SummaryRun[]) => new Map(items.flatMap(run =>
      run.checks.map(check => [`${run.scenario} #${run.repeat} / ${check.name}`, check.passed] as const)));
    const left = flatten(a);
    const right = flatten(b);
    return [...new Set([...left.keys(), ...right.keys()])].flatMap(key => {
      const previous = left.get(key);
      const current = right.get(key);
      if (previous === current) return [];
      const direction = previous === undefined ? 'Added' : current === undefined ? 'Removed' : current ? 'Improved' : 'Regressed';
      return [`${direction}: ${key}`];
    });
  };
  const scenarios = [...new Set([...Object.keys(old.scenarios), ...Object.keys(next.scenarios)])];
  const baseline = (item: typeof old.overall | undefined) => item ? `${item.passed}/${item.checks}` : '-';
  const errors = (item: typeof old.overall | undefined) => item ? `${item.errors}/${item.planned}` : '-';
  const row = (name: string, a: typeof old.overall | undefined, b: typeof old.overall | undefined) => {
    const skipped = unavailable(a) || unavailable(b);
    return [
      name, baseline(a), baseline(b), errors(a), errors(b),
      skipped ? '-' : signed((b?.guidance.characters ?? 0) - (a?.guidance.characters ?? 0)),
      skipped ? '-' : signed((b?.guidance.approximateTokens ?? 0) - (a?.guidance.approximateTokens ?? 0)),
    ];
  };
  const rows = scenarios.map(name => row(name, old.scenarios[name], next.scenarios[name]));
  rows.push(row('Overall', old.overall, next.overall));
  const skipped = new Set(scenarios.filter(name => unavailable(old.scenarios[name]) || unavailable(next.scenarios[name])));
  const notes = [...skipped].map(name => `Comparison unavailable for ${name}: errored or unattempted conversations.`);
  if (unavailable(old.overall) || unavailable(next.overall)) notes.push('Overall comparison unavailable: errored or unattempted conversations.');
  return [table(['Scenario', 'Before', 'After', 'Before errors/planned', 'After errors/planned', 'Guidance chars Δ', 'Approx. tokens Δ'], rows),
    ...notes, ...detail(before.runs.filter(run => !skipped.has(run.scenario)), after.runs.filter(run => !skipped.has(run.scenario)))].join('\n') + '\n';
}

export function readResults(path: string): ResultFile {
  return resultFile.parse(JSON.parse(readFileSync(path, 'utf8')));
}
