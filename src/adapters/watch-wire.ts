import { isDay } from '../time.ts';

export type WireObject = Record<string, unknown>;
export type Instant = { seconds: number; nanos: number };

export function object(value: unknown): value is WireObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const array = (value: unknown): value is unknown[] => Array.isArray(value);

export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function instant(value: unknown): Instant | undefined {
  if (typeof value !== 'string') return;
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(value);
  if (!match?.[1] || !isDay(match[1])) return;
  return {
    seconds: Date.parse(`${value.slice(0, 19)}Z`) / 1000,
    nanos: Number((match[5] ?? '').padEnd(9, '0')),
  };
}

export function compareTime(a: Instant, b: Instant): number {
  return a.seconds - b.seconds || a.nanos - b.nanos;
}

export function elapsedFloor(start: Instant, end: Instant): number {
  return end.seconds - start.seconds - Number(end.nanos < start.nanos);
}

export function elapsedSeconds(start: Instant, end: Instant): number {
  const nanos = BigInt(end.seconds - start.seconds) * 1_000_000_000n + BigInt(end.nanos - start.nanos);
  return Number(nanos) / 1e9;
}

export function civilOffset(value: unknown): number | undefined {
  if (value === 'Z') return 0;
  const match = typeof value === 'string' && /^([+-])([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' && minutes !== 0 ? -minutes : minutes;
}

export function coreTime(time: Instant, offset = 0): string | undefined {
  const ms = Math.floor(time.nanos / 1e6);
  const date = new Date((time.seconds + offset * 60) * 1000 + ms);
  const year = date.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return;
  const local = date.toISOString();
  if (offset === 0) return local;
  const minutes = Math.abs(offset);
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `${local.slice(0, -1)}${offset < 0 ? '-' : '+'}${hh}:${mm}`;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function duplicateKey(json: string): boolean {
  const stack: Set<string>[] = [];
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}]/gs;
  const colon = /[ \t\r\n]*:/y;
  // Native JSON parsing already checked the grammar. Only a string before a
  // colon is a property name, and only objects introduce a property scope.
  for (const token of json.matchAll(tokens)) {
    if (token[0] === '{') stack.push(new Set());
    else if (token[0] === '}') stack.pop();
    else {
      colon.lastIndex = token.index + token[0].length;
      if (!colon.test(json)) continue;
      const key = JSON.parse(token[0]) as string;
      const keys = stack.at(-1);
      if (keys?.has(key)) return true;
      keys?.add(key);
    }
  }
  return false;
}

export function parseDelivery(body: Buffer): { value: unknown } | undefined {
  try {
    const json = decoder.decode(body);
    const value: unknown = JSON.parse(json, (key: string, value: unknown, context?: { source?: string }): unknown => {
      // Health Connect client versions are integer literals and can exceed
      // Number.MAX_SAFE_INTEGER. Only revision metadata needs lossless numbers.
      if (key === 'client_record_version' && context?.source && /^-?\d+$/.test(context.source)) {
        return BigInt(context.source);
      }
      return value;
    });
    return duplicateKey(json) ? undefined : { value };
  } catch {
    return;
  }
}
