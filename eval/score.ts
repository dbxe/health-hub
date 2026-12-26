import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { object, packet, scenario, type Call, type Guidance, type JudgeInput, type Judgment, type ObjectJson, type Packet, type Scenario } from './protocol.ts';

export function loadScenarios(dir: string): Scenario[] {
  const names = new Set<string>();
  return readdirSync(dir).filter(file => file.endsWith('.json')).sort().map(file => {
    try {
      const entry = scenario.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (names.has(entry.name)) throw new Error(`Duplicate scenario name: ${entry.name}`);
      names.add(entry.name);
      const checks = new Set<string>();
      for (const check of entry.checks) {
        if (checks.has(check.name)) throw new Error(`Duplicate check name: ${check.name}`);
        checks.add(check.name);
        const turns = check.kind === 'sql' ? [check.afterTurn] :
          check.kind === 'ordered' ? check.calls.map(call => call.turn) :
          check.source.kind === 'answer' ? [check.source.turn] : [];
        if (turns.some(turn => turn !== undefined && turn > entry.messages.length)) {
          throw new Error(`Check "${check.name}" references a missing turn`);
        }
      }
      return entry;
    } catch (error) {
      throw new Error(`${file}: ${String(error)}`);
    }
  });
}

export function readTrace(trace: string): Packet[] {
  return trace.split('\n').filter(Boolean).map(line => packet.parse(JSON.parse(line)));
}

function asObject(value: unknown): ObjectJson | undefined {
  const parsed = object.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function resultText(result: ObjectJson): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const text = blocks.flatMap(block => {
    const content = asObject(block);
    return content?.type === 'text' && typeof content.text === 'string' ? [content.text] : [];
  });
  return text.length ? text.join('\n') : result.structuredContent === undefined ? '' : JSON.stringify(result.structuredContent);
}

function descriptionTexts(value: ObjectJson[string]): string[] {
  if (Array.isArray(value)) return value.flatMap(descriptionTexts);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'description' && typeof child === 'string' ? [child] : descriptionTexts(child));
}

function responseKey({ connection, message }: Packet): string {
  return JSON.stringify([connection, message.id]);
}

export function measure(turns: Packet[][], guideTool = 'guide'): { calls: Call[]; guidance: Guidance } {
  let instructions: string | null = null;
  const descriptions = new Map<string, string[]>();
  const calls: Call[] = [];
  const guideFetches: Guidance['guideFetches'] = [];

  for (const [index, packets] of turns.entries()) {
    const responses = new Map(packets.filter(frame => frame.direction === 'server' && frame.message.id !== undefined)
      .map(frame => [responseKey(frame), frame.message]));
    for (const frame of packets) {
      if (frame.direction !== 'client') continue;
      const { connection, message } = frame;
      const response = responses.get(responseKey(frame)) ?? null;
      const result = asObject(response?.result);
      if (message.method === 'initialize' && typeof result?.instructions === 'string') {
        instructions ??= result.instructions;
      }
      if (message.method === 'tools/list' && Array.isArray(result?.tools)) {
        for (const definition of result.tools) {
          const tool = asObject(definition);
          if (typeof tool?.name === 'string') descriptions.set(tool.name, descriptionTexts(tool));
        }
      }
      const params = asObject(message.params);
      if (message.method !== 'tools/call' || typeof params?.name !== 'string') continue;
      const call = { turn: index + 1, connection, tool: params.name, args: asObject(params.arguments) ?? {}, response };
      calls.push(call);
      if (call.tool === guideTool && result && !result.isError) {
        guideFetches.push({ turn: call.turn, tool: call.tool, text: resultText(result) });
      }
    }
  }

  const characters = (texts: Iterable<string>) => Array.from(texts).reduce((n, text) => n + [...text].length, 0);
  const size = (characters: number) => ({ characters, approximateTokens: Math.ceil(characters / 4) });
  const instructionsSize = size(characters([instructions ?? '']));
  const descriptionsSize = size(characters([...descriptions.values()].flat()));
  const fetchedSize = size(characters(guideFetches.map(fetch => fetch.text)));
  const total = size(instructionsSize.characters + descriptionsSize.characters + fetchedSize.characters);
  return {
    calls,
    guidance: { instructions, toolDescriptions: Object.fromEntries(descriptions), guideFetches,
      instructionsSize, descriptionsSize, fetchedSize, total },
  };
}

function contains(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every(item => actual.some(value => contains(value, item)));
  }
  if (expected !== null && typeof expected === 'object') {
    const value = asObject(actual);
    return value !== undefined && Object.entries(expected).every(([key, item]) =>
      Object.hasOwn(value, key) && contains(value[key], item));
  }
  return actual === expected;
}

export function sqlCheck(archive: string, sql: string): boolean {
  using db = new DatabaseSync(archive, { readOnly: true });
  const rows = db.prepare(sql).all();
  const rowsValues = rows.map(row => Object.values(row));
  return rowsValues.length === 1 && rowsValues[0]?.length === 1 && rowsValues[0][0] === 1;
}

export function storedText(archive: string, sql: string): string | null {
  using db = new DatabaseSync(archive, { readOnly: true });
  const rows = db.prepare(sql).all();
  if (!rows.length) return null;
  const values = Object.values(rows[0]!);
  if (rows.length !== 1 || values.length !== 1 || (typeof values[0] !== 'string' && values[0] !== null)) {
    throw new Error('A judged archive SELECT must return one text or null cell, or no row');
  }
  return values[0];
}

export function judgmentInput(entry: Scenario, check: Judgment, text: string | null): JudgeInput {
  const end = check.source.kind === 'answer' ? check.source.turn : entry.messages.length;
  return { messages: entry.messages.slice(0, end), text, question: check.question };
}

type SqlCheck = Extract<Scenario['checks'][number], { kind: 'sql' }>;

export async function checkScenario(
  entry: Scenario, calls: Call[], sql: (check: SqlCheck) => boolean, judge: (check: Judgment) => Promise<boolean>,
) {
  const checks: { name: string; kind: Scenario['checks'][number]['kind']; passed: boolean }[] = [];
  for (const check of entry.checks) {
    let passed: boolean;
    switch (check.kind) {
      case 'sql':
        passed = sql(check);
        break;
      case 'judged':
        passed = await judge(check);
        break;
      case 'ordered': {
        let previous = -1;
        passed = check.calls.every(expected => {
          previous = calls.findIndex((call, index) => {
            const result = asObject(call.response?.result);
            return index > previous && call.tool === expected.tool && result !== undefined && !result.isError &&
              (expected.turn === undefined || call.turn === expected.turn) &&
              (expected.dryRun === undefined || (call.args.dry_run === true) === expected.dryRun) &&
              contains(call.args, expected.args ?? {}) &&
              (expected.results === undefined || expected.results.some(match => contains(result.structuredContent, match)));
          });
          return previous >= 0;
        });
        break;
      }
    }
    checks.push({ name: check.name, kind: check.kind, passed });
  }
  return checks;
}
