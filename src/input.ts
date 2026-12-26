import { createHash } from 'node:crypto';
import { z } from 'zod';
import { eventKindSchema, metricSchema } from './vocabulary.ts';
import { isDay, isZone } from './time.ts';
export { Refusal, rejectPrototypeKeys } from './refusal.ts';

const label = z.string().min(1);
const id = z.int().positive();
const day = z.string().refine(isDay, 'Expected a date in YYYY-MM-DD form');
const zone = z.string().refine(isZone, 'Expected an IANA time zone');
const precision = z.enum(['exact', 'approx', 'day']);
const basis = z.enum(['device', 'lab', 'label', 'computed', 'estimate', 'self_report', 'imported']);
const qualifier = z.enum(['<', '<=', '>', '>=']);
const value = z.union([z.number(), z.string()]);

// Preserve keys through SDK validation so the semantic check can refuse them.
const jsonValue = z.json();
export const objectJson = z.record(z.string(), jsonValue);
const attributes = z.unknown().refine(value => objectJson.safeParse(value).success, 'Expected a JSON object')
  .meta({ type: 'object' });
const profileValue = z.unknown().refine(value => jsonValue.safeParse(value).success, 'Expected a JSON value');

const control = {
  request_key: label.optional(),
  dry_run: z.boolean().optional(),
};

const observationFields = {
  value,
  unit: label.optional(),
  qualifier: qualifier.optional(),
  reported_value: z.string().optional(),
  reported_name: z.string().optional(),
  ref_low: z.number().optional(),
  ref_high: z.number().optional(),
  ref_text: z.string().optional(),
  flag: z.string().optional(),
  basis: basis.optional(),
  note: z.string().optional(),
};

export const childObservation = z.strictObject({
  metric: label,
  source_key: label.optional(),
  ...observationFields,
});

export const observationInput = childObservation.extend({
  at: label,
  tz: zone.optional(),
  time_precision: precision.optional(),
  basis,
});

const attachedObservation = childObservation.extend({ event_id: id, basis });

const eventFields = {
  start: label,
  end: label.optional(),
  tz: zone.optional(),
  attributes: attributes.optional(),
  basis,
  note: z.string().optional(),
};

export const eventInput = z.strictObject({
  kind: label,
  source_key: label.optional(),
  time_precision: precision.optional(),
  observations: z.array(childObservation).optional(),
  ...eventFields,
});

export const recordInput = z.strictObject({
  ...control,
  observations: z.array(z.union([observationInput, attachedObservation])).max(200).optional(),
  events: z.array(eventInput).max(200).optional(),
}).refine(({ observations = [], events = [] }) =>
  observations.length + events.reduce((count, event) => count + 1 + (event.observations?.length ?? 0), 0) <= 200,
'At most 200 records are allowed, including children');

export const defineInput = z.strictObject({
  ...control,
  metrics: z.array(metricSchema).max(200).optional(),
  event_kinds: z.array(eventKindSchema).max(200).optional(),
}).refine(({ metrics = [], event_kinds = [] }) => metrics.length + event_kinds.length <= 200,
'At most 200 entries are allowed');

const operation = {
  id,
  delete: z.literal(true).optional(),
  restore: z.literal(true).optional(),
};

const quantity = { amount: z.number().positive(), unit: label };
const foodQuantity = z.strictObject({ ...quantity, unit: z.enum(['g', 'ml', 'serving']) });
const ingredient = z.strictObject({ food_id: id, ...quantity });
const keyedIngredient = z.strictObject({ food_key: label, ...quantity });
const nutrientInput = z.strictObject({
  value: z.number().nonnegative(),
  unit: label.optional(),
  basis: basis.optional(),
  reported_value: z.string().optional(),
});
export const nutrientInputs = z.record(label, nutrientInput);
const { $schema: _nutrientSchema, ...nutrientProperties } = z.toJSONSchema(nutrientInput, { io: 'input' });
const nutrients = z.unknown().refine(value => nutrientInputs.safeParse(value).success,
  'Expected nutrient names with value, unit and optional basis')
  .meta({ type: 'object', additionalProperties: nutrientProperties });

const foodFields = {
  id: id.optional(),
  name: label,
  aliases: z.array(label).optional(),
  brand: z.string().nullable().optional(),
  basis,
  note: z.string().nullable().optional(),
  source_key: label.optional(),
};

const itemFood = z.strictObject({
  ...foodFields,
  kind: z.literal('item'),
  per: foodQuantity,
  nutrients,
  servings: z.array(z.strictObject({ name: label, amount: z.number().positive() })).optional(),
});
const recipe = z.strictObject({
  ...foodFields,
  kind: z.literal('recipe'),
  ingredients: z.array(ingredient).min(1).max(199),
  yield: z.strictObject({ grams: z.number().positive().optional(), servings: z.number().positive().optional() })
    .refine(value => value.grams !== undefined || value.servings !== undefined, 'Provide a yield in grams or servings'),
});
export const foodInput = z.discriminatedUnion('kind', [itemFood, recipe]);

export const saveFoodInput = z.strictObject({
  ...control,
  foods: z.array(foodInput).min(1).max(200),
}).refine(({ foods }) => foods.reduce((total, food) =>
  total + 1 + (food.kind === 'recipe' ? food.ingredients.length : 0), 0) <= 200,
'At most 200 foods and ingredients may be submitted together');

const lineSource = { source_key: label.optional() };
const linkedLine = ingredient.extend(lineSource);
const adHocLine = z.strictObject({
  ...lineSource,
  name: label,
  nutrients,
  amount: quantity.amount.optional(),
  unit: quantity.unit.optional(),
  basis,
  save_as_food: z.boolean().optional(),
});
const mealLine = z.union([
  linkedLine,
  z.strictObject({ ...lineSource, from_intake_id: id, scale: z.number().positive().optional() }),
  adHocLine,
]);

const mealTime = { at: label.optional(), day: day.optional(), tz: zone.optional() };
function oneMealTime(value: { at?: string; day?: string }): boolean {
  return (value.at === undefined) !== (value.day === undefined);
}

const newMeal = z.strictObject({
  ...mealTime,
  slot: label,
  note: z.string().optional(),
  items: z.array(mealLine).max(199),
});
export const newMealInput = newMeal.refine(oneMealTime, 'Provide exactly one of at or day');

export const logIntakeInput = z.strictObject({
  ...control,
  meals: z.array(z.union([
    newMealInput,
    z.strictObject({ meal_id: id, items: z.array(mealLine).min(1).max(199) }),
    z.strictObject({
      ...mealTime, copy_from_meal_id: id, slot: label.optional(), scale: z.number().positive().optional(),
    }).refine(oneMealTime, 'Provide exactly one of at or day'),
  ])).min(1).max(200),
});

export const findFoodsInput = z.strictObject({
  queries: z.array(label).min(1).max(20).optional(),
  mode: z.enum(['search', 'recent', 'frequent', 'usual']).optional(),
  slot: label.optional(),
  include_archived: z.boolean().optional(),
  limit: z.int().min(1).max(50).optional(),
});

const backfillRange = { from_day: day.optional(), to_day: day.optional() };
const foodBackfill = z.union([
  z.strictObject({ ...backfillRange, nutrients: z.array(label).min(1).max(100) }),
  z.strictObject({ ...backfillRange, replace_with_food_id: id }),
]).refine(({ from_day, to_day }) => from_day === undefined || to_day === undefined || from_day <= to_day,
  'from_day must be on or before to_day');
export type FoodBackfill = z.infer<typeof foodBackfill>;

export const amendInput = z.strictObject({
  ...control,
  changes: z.array(z.discriminatedUnion('type', [
    z.strictObject({
      ...operation,
      type: z.literal('observation'),
      set: z.strictObject({
        value: value.optional(),
        unit: label.optional(),
        qualifier: qualifier.nullable().optional(),
        reported_value: z.string().nullable().optional(),
        ref_low: z.number().nullable().optional(),
        ref_high: z.number().nullable().optional(),
        ref_text: z.string().nullable().optional(),
        flag: z.string().nullable().optional(),
        basis: basis.optional(),
        note: z.string().nullable().optional(),
        at: label.optional(),
        tz: zone.optional(),
      }).optional(),
    }),
    z.strictObject({
      ...operation,
      type: z.literal('event'),
      set: z.strictObject({
        ...eventFields,
        end: label.nullable(),
        attributes: attributes.nullable(),
        note: z.string().nullable(),
      }).partial().optional(),
    }),
    z.strictObject({
      ...operation,
      type: z.literal('intake'),
      set: z.strictObject({
        food_id: id, ...quantity, meal_id: id, nutrients, note: z.string().nullable(),
      }).partial().optional(),
    }),
    z.strictObject({ type: z.literal('food'), id, set: z.strictObject({ archived: z.boolean() }).optional(),
      backfill: foodBackfill.optional() })
      .refine(change => (change.set === undefined) !== (change.backfill === undefined),
        'A food change requires exactly one of set or backfill'),
    z.strictObject({ ...operation, type: z.literal('context') }),
  ])).max(200).refine(changes => changes.every(change => change.type === 'food' ||
    Number('set' in change && change.set !== undefined) + Number('delete' in change && change.delete === true)
      + Number('restore' in change && change.restore === true) === 1),
  'Each change requires exactly one of set, delete, or restore'),
});

const contextFields = {
  id: id.optional(), valid_from: day.optional(), valid_to: day.nullable().optional(), note: z.string().nullable().optional(),
};
export const contextKind = z.enum(['target', 'profile', 'resource', 'goal', 'note', 'supplement']);
export const targetBody = z.strictObject({ metric: label, min: z.number().optional(), max: z.number().optional(), unit: label });
export const resourceBody = z.strictObject({ name: label, tags: z.array(label).optional(),
  location: z.string().optional(), note: z.string().optional() });
export const goalBody = z.strictObject({ text: label, metrics: z.array(label).optional() });
export const noteBody = z.strictObject({ text: label });
const supplementFields = { name: label, amount: z.number().positive(), unit: label, basis };
const supplementBody = z.strictObject({
  ...supplementFields,
  amount: supplementFields.amount.describe('Amount taken each day.'),
  unit: label.describe('Unit as stated. It is kept verbatim.'),
  nutrients: nutrients.describe('Nutrients provided by the whole daily amount.').optional(),
});
export const storedSupplementBody = z.strictObject({
  ...supplementFields,
  nutrients: z.record(label, z.strictObject({
    value: z.number().nonnegative(), unit: label, basis,
    reported_value: z.string().nullable(), reported_unit: z.string().nullable(),
  })).optional(),
});

const contextWrite = z.discriminatedUnion('kind', [
  z.strictObject({ ...contextFields, kind: z.literal('profile'), body: z.strictObject({ key: label, value: profileValue }) }),
  z.strictObject({ ...contextFields, kind: z.literal('target'), body: targetBody }),
  z.strictObject({ ...contextFields, kind: z.literal('resource'), body: resourceBody }),
  z.strictObject({ ...contextFields, kind: z.literal('goal'), body: goalBody }),
  z.strictObject({ ...contextFields, kind: z.literal('note'), body: noteBody }),
  z.strictObject({ ...contextFields, kind: z.literal('supplement'), body: supplementBody }),
]);

export const contextInput = z.strictObject({
  ...control,
  items: z.array(z.union([contextWrite, z.strictObject({ id, kind: contextKind.optional(), valid_to: day.nullable() })])).max(200),
});

export const overviewInput = z.strictObject({ as_of_day: day.optional() });

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'Expected a time in HH:MM form');
const reducer = metricSchema.shape.daily_reducer;
export const queryAttributes = z.record(label, z.union([z.string(), z.number(), z.boolean()]))
  .refine(values => Object.keys(values).length <= 100, 'At most 100 attribute filters are allowed');
const { $schema: _queryAttributeSchema, ...attributeDescription } = z.toJSONSchema(queryAttributes, { io: 'input' });
const eventFilter = z.strictObject({
  attributes: z.unknown().refine(value => queryAttributes.safeParse(value).success,
    'Expected up to 100 string, number or boolean attribute filters').meta(attributeDescription).optional(),
  start_local_after: clockTime.optional(), start_local_before: clockTime.optional(),
  min_duration_min: z.number().nonnegative().optional(),
});
const queryEvent = { event_kind: label, where: eventFilter.optional() };
const queryRange = { from_day: day, to_day: day };
const rangeInput = z.strictObject(queryRange).refine(({ from_day, to_day }) => from_day <= to_day, 'Invalid day range');
const seriesIndex = z.int().min(0).max(5).describe('Zero-based index in series');

export const queryInput = z.strictObject({
  ...queryRange,
  series: z.array(z.union([
    z.strictObject({ metric: label, reducer: reducer.optional(),
      supplements: z.boolean().describe('Only nutrient sums include supplements. False reads food alone.').optional() }),
    z.strictObject({ ...queryEvent, measure: z.enum(['count', 'duration_min', 'start_local', 'end_local']) }),
    z.strictObject({ ...queryEvent, attribute: label, reducer }),
  ])).min(1).max(6),
  bucket: z.enum(['day', 'week', 'month', 'all']).optional(),
  split: z.array(z.strictObject({
    when: z.array(z.union([
      z.strictObject(queryEvent),
      z.strictObject({ metric: label, op: z.enum(['<', '<=', '>', '>=']), value: z.number(), unit: label.optional() }),
    ])).min(1).max(100),
    offset_days: z.int().nonnegative().optional(),
  })).max(4).optional(),
  compare_to: rangeInput.optional(),
  correlate: z.strictObject({ a: seriesIndex, b: seriesIndex, lag_days: z.int().optional() }).optional(),
}).refine(({ from_day, to_day }) => from_day <= to_day, 'Invalid day range')
  .refine(({ correlate, series }) => !correlate || Math.max(correlate.a, correlate.b) < series.length,
    'Correlation indices must refer to submitted series');

export type QueryInput = z.infer<typeof queryInput>;
export type EventFilter = z.infer<typeof eventFilter>;

export const findVocabularyInput = z.strictObject({
  names: z.array(label).max(100).optional(),
  query: label.optional(),
  category: metricSchema.shape.category.optional(),
  with_data: z.boolean().optional(),
  limit: z.int().min(1).max(200).optional(),
  cursor: label.optional(),
});

export const recordType = z.enum(['observation', 'event', 'intake', 'food', 'context', 'change']);
export const getRecordsInput = z.strictObject({
  types: z.array(recordType).min(1).max(6),
  from_day: day.optional(),
  to_day: day.optional(),
  kinds: z.array(label).max(200).optional(),
  metrics: z.array(label).max(200).optional(),
  ids: z.array(id).max(200).optional(),
  include_deleted: z.boolean().optional(),
  limit: z.int().min(1).max(200).optional(),
  cursor: label.optional(),
}).refine(({ from_day, to_day }) => !from_day || !to_day || from_day <= to_day, 'Invalid day range');

export const adapterSource = z.strictObject({
  key: label,
  name: label,
});

const importedFood = z.discriminatedUnion('kind', [itemFood, recipe.extend({
  ingredients: z.array(z.union([ingredient, keyedIngredient])).min(1).max(199),
})]);
const keyedLine = keyedIngredient.extend({ ...lineSource, nutrients: nutrients.optional(), grams: z.number().nonnegative().optional() })
  .refine(line => line.grams === undefined || line.nutrients !== undefined, 'A logged gram weight requires logged nutrients');
const importedLine = z.union([linkedLine, keyedLine, adHocLine.omit({ save_as_food: true })],
  { error: 'Import meal lines must use food_key, food_id or ad-hoc nutrients. save_as_food and from_intake_id are not supported.' });
const importedMeal = newMeal.extend({ items: z.array(importedLine).max(199) })
  .refine(oneMealTime, 'Provide exactly one of at or day');

export const importItem = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('observation'), source_key: label, data: observationInput }),
  z.strictObject({ type: z.literal('event'), source_key: label, data: eventInput }),
  z.strictObject({ type: z.literal('food'), source_key: label, data: importedFood }),
  z.strictObject({ type: z.literal('meal'), source_key: label, data: importedMeal }),
]);

export type Observation = z.infer<typeof observationInput>;
export type Child = z.infer<typeof childObservation>;
export type Event = z.infer<typeof eventInput>;
export type FoodInput = z.infer<typeof foodInput>;
export type NewMeal = z.infer<typeof newMealInput>;
export type MealLine = z.infer<typeof mealLine>;
export type LogIntakeInput = z.infer<typeof logIntakeInput>;
export type FindFoodsInput = z.infer<typeof findFoodsInput>;
export type RecordInput = z.infer<typeof recordInput>;
export type DefineInput = z.infer<typeof defineInput>;
export type AmendInput = z.infer<typeof amendInput>;
export type ContextInput = z.infer<typeof contextInput>;
export type FindVocabularyInput = z.infer<typeof findVocabularyInput>;
export type GetRecordsInput = z.infer<typeof getRecordsInput>;
export type RecordType = z.infer<typeof recordType>;
export type ImportItem = z.infer<typeof importItem>;
export type AdapterSource = z.infer<typeof adapterSource>;

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const properties: Array<[string, unknown]> = Object.entries(value);
    const entries = properties.filter(([, item]) => item !== undefined);
    entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function requestHash(args: unknown): string {
  return createHash('sha256').update(canonical(args)).digest('hex');
}
