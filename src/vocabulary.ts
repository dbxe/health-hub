import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { rejectPrototypeKeys } from './refusal.ts';
import { validateMetricRules } from './units.ts';

const key = z.string().regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/);
const nonEmpty = z.string().trim().min(1);

export function matchKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[\s\p{White_Space}]+/gu, ' ').trim();
}

const alias = z.string().refine(value => matchKey(value) !== '', 'Alias must have a match key');

const entry = z.strictObject({
  key,
  name: nonEmpty,
  description: z.string(),
});

const codeValues = z.record(z.string(), z.string());
// Retain dictionary keys through MCP validation for the shared JSON checks.
const codes = z.unknown().refine(value => codeValues.safeParse(value).success,
  'Expected a dictionary of string codes').meta({ type: 'object', additionalProperties: { type: 'string' } });

export const metricSchema = entry.extend({
    category: z.enum(['nutrient', 'body', 'vital', 'lab', 'sleep', 'activity', 'other']),
    unit: nonEmpty,
    value_type: z.enum(['number', 'text']),
    daily_reducer: z.enum(['sum', 'mean', 'last', 'min', 'max']),
    display_unit: nonEmpty.nullable().optional(),
    codes: codes.nullable().optional(),
    conversions: z.array(z.strictObject({
      unit: nonEmpty,
      factor: z.number().positive(),
      offset: z.number().default(0),
    })).optional(),
    aliases: z.array(z.union([
      alias,
      z.strictObject({ alias, input_factor: z.number().optional() }),
    ])).optional(),
});

export const eventKindSchema = entry.extend({ aliases: z.array(alias).optional() });

export const vocabularySchema = z.strictObject({
  metrics: z.array(metricSchema).default([]),
  event_kinds: z.array(eventKindSchema).default([]),
  meal_slots: z.array(z.strictObject({
    key,
    nominal_local_time: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  })).default([]),
});

export type VocabularyFile = z.output<typeof vocabularySchema>;

export function readVocabulary(path: string | URL, { includeMeal = false } = {}): VocabularyFile {
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const result = vocabularySchema.parse(data);
  if (includeMeal && !result.event_kinds.some(item => item.key === 'meal')) {
    result.event_kinds.push({ key: 'meal', name: 'Meal', description: 'Food and drink consumed together', aliases: [] });
  }
  const matches = new Map<string, string>();

  function reserve(label: string, kind: string, key: string, alias = false) {
    const match = matchKey(label);
    const existing = matches.get(match);
    const entry = alias ? `${kind} "${key}" alias "${label}"` : `${kind} "${key}"`;
    if (existing !== undefined) {
      throw new Error(`Vocabulary match key "${match}" collides for ${existing} and ${entry}`);
    }
    matches.set(match, entry);
  }

  const entries = [
    ...result.metrics.map(item => ({ item, kind: 'metric' })),
    ...result.event_kinds.map(item => ({ item, kind: 'event kind' })),
  ];
  for (const { item, kind } of entries) reserve(item.key, kind, item.key);
  for (const { item, kind } of entries) {
    for (const alias of item.aliases ?? []) reserve(typeof alias === 'string' ? alias : alias.alias, kind, item.key, true);
  }
  const slots = new Set<string>();
  for (const slot of result.meal_slots) {
    if (slots.has(slot.key)) throw new Error(`Duplicate meal slot key "${slot.key}"`);
    slots.add(slot.key);
  }
  for (const metric of result.metrics) {
    rejectPrototypeKeys(metric.codes);
    validateMetricRules(metric.key, metric.unit, metric.conversions ?? [], metric.display_unit, metric.aliases ?? [], metric.daily_reducer);
  }
  return result;
}
