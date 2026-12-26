import { Refusal } from './refusal.ts';

type Affine = { factor: number; offset: number };
export type Conversion = Affine & { unit: string };

const shared: ReadonlyArray<Readonly<Record<string, number | Affine>>> = [
  { mg: 0.001, g: 1, kg: 1000, 'µg': 0.000001, 'μg': 0.000001, ug: 0.000001, mcg: 0.000001,
    ng: 0.000000001, oz: 28.349523125, lb: 453.59237 },
  { ml: 1, mL: 1, cl: 10, dl: 100, l: 1000, L: 1000, tsp: 4.92892159375, tbsp: 14.78676478125, cup: 236.5882365, 'fl oz': 29.5735295625 },
  { J: 1, kJ: 1000, cal: 4.184, kcal: 4184, Wh: 3600, kWh: 3_600_000 },
  { mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, mi: 1609.344 },
  { '°C': 1, C: 1, '°F': { factor: 5 / 9, offset: -32 * 5 / 9 }, F: { factor: 5 / 9, offset: -32 * 5 / 9 }, K: { factor: 1, offset: -273.15 } },
  { ms: 0.001, s: 1, min: 60, h: 3600, d: 86_400 },
  { Hz: 1, kHz: 1000, bpm: 1 / 60, rpm: 1 / 60 },
  { '1': 1, '%': 0.01 },
];

const dimensionless = new Set(['1', '%', 'count', 'score']);
const micrograms = new Set(['µg', 'μg', 'ug', 'mcg']);
const identity = { factor: 1, offset: 0 };

function affine(unit: number | Affine): Affine {
  return typeof unit === 'number' ? { factor: unit, offset: 0 } : unit;
}

function effectiveRule(from: string, to: string, local: readonly Conversion[]): Affine | undefined {
  if (from === to) return identity;
  const custom = local.find(item => item.unit === from) ??
    (micrograms.has(from) ? local.find(item => micrograms.has(item.unit)) : undefined);
  if (custom) return custom;
  for (const group of shared) {
    if (!Object.hasOwn(group, from) || !Object.hasOwn(group, to)) continue;
    const input = group[from];
    const output = group[to];
    if (input === undefined || output === undefined) continue;
    const a = affine(input);
    const b = affine(output);
    return { factor: a.factor / b.factor, offset: (a.offset - b.offset) / b.factor };
  }
}

export function conversion(from: string, to: string, local: readonly Conversion[] = []): Affine {
  const rule = effectiveRule(from, to, local);
  if (!rule) throw new Refusal(`No conversion from ${from} to ${to}`);
  return rule;
}

export function convertibleUnits(unit: string): string[] {
  const group = shared.find(units => Object.hasOwn(units, unit));
  return [unit, ...Object.keys(group ?? {}).filter(candidate => candidate !== unit)];
}

export function boundRoundoff(scale: number): number {
  // Allow a few floating-point steps without treating nearby decimal values as equal.
  return Math.abs(scale) * (4 * Number.EPSILON);
}

export function exceedsBound(value: number, bound: number, roundoff = 0): boolean {
  return value - bound > Math.max(boundRoundoff(value), boundRoundoff(bound)) + roundoff;
}

const sumOffset = 'A metric whose daily reducer is sum cannot have a conversion with an offset';

function sameRule(a: Affine, b: Affine | undefined): boolean {
  return a.factor === b?.factor && a.offset === b.offset;
}

export function validateMetricRules(
  key: string, unit: string, rules: readonly Conversion[], display: string | null | undefined,
  aliases: ReadonlyArray<string | { input_factor?: number }>, reducer: string,
): void {
  const units = new Set<string>();
  for (const rule of rules) {
    if (units.has(rule.unit)) throw new Refusal(`Duplicate conversion unit "${rule.unit}" for metric "${key}"`);
    units.add(rule.unit);
    if (rule.unit === unit && !sameRule(rule, identity)) {
      throw new Refusal(`Use the identity conversion for the metric's own unit ${unit}`);
    }
  }
  for (const alias of aliases) {
    if (typeof alias !== 'string' && alias.input_factor !== undefined && alias.input_factor <= 0) {
      throw new Refusal(`The input factor for metric ${key} must be positive`);
    }
  }
  const displayRule = typeof display === 'string' ? conversion(display, unit, rules) : undefined;
  if (reducer === 'sum' && (rules.some(rule => rule.offset !== 0) || (displayRule?.offset ?? 0) !== 0)) {
    throw new Refusal(`${sumOffset}: ${key}`);
  }
}

export function preserveConversions(
  fromUnit: string, before: readonly Conversion[], toUnit: string, proposed: readonly Conversion[],
): Conversion[] {
  const priorUnits = new Set([fromUnit, ...before.map(rule => rule.unit)]);
  for (const group of shared) {
    if (Object.hasOwn(group, fromUnit)) for (const unit of Object.keys(group)) priorUnits.add(unit);
  }
  for (const unit of priorUnits) {
    const rule = effectiveRule(unit, fromUnit, before);
    if (rule && !sameRule(rule, effectiveRule(unit, toUnit, proposed))) {
      throw new Refusal(`Cannot change or remove the existing conversion from ${unit}. Keep its current factor and offset.`);
    }
  }
  // Preserve the original representation of an effective rule.
  return [...before, ...proposed.filter(rule => !priorUnits.has(rule.unit))];
}

export function toCanonical(
  value: number, unit: string | undefined, canonical: string, local: readonly Conversion[],
  { factor = 1, summed = false }: { factor?: number; summed?: boolean } = {},
): number {
  if (unit === undefined && !dimensionless.has(canonical)) throw new Refusal(`A unit is required for ${canonical}`);
  const rule = conversion(unit ?? canonical, canonical, local);
  if (summed && rule.offset !== 0) throw new Refusal(sumOffset);
  const amount = (value * rule.factor + rule.offset) * factor;
  if (!Number.isFinite(amount)) throw new Refusal('Converted value is outside the finite number range');
  return amount;
}

export function toDisplay(value: number, canonical: string, display: string, local: readonly Conversion[]): number {
  const rule = conversion(display, canonical, local);
  return (value - rule.offset) / rule.factor;
}
