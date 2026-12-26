import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Writer } from './core.ts';
import { numberField, openServiceDatabase, type Row, type ServiceDatabase } from './db.ts';
import { adapterSource, canonical, importItem, rejectPrototypeKeys, Refusal,
  type AdapterSource, type Event, type FoodInput, type ImportItem } from './input.ts';
import { vocabularySchema, type VocabularyFile } from './vocabulary.ts';

export interface SourceAdapter<Options = undefined> {
  source: AdapterSource;
  vocabulary?: z.input<typeof vocabularySchema>;
  read(options: Options): AsyncIterable<ImportItem>;
}

type Type = 'observation' | 'event' | 'intake' | 'food';
type Outcome = 'stored' | 'changed' | 'unchanged' | 'removed' | 'skipped_deleted' | 'conflicts' | 'refused';
type Count = Record<Outcome, number> & { record_type: Type; day: string | null };
type Note = { record_type: Type | null; source_key: string | null; day: string | null; reason: string };
type Result = { count: Outcome; type: Type; day: string | null; note?: Note };
type ItemResults = { results: Result[]; refused?: Note; conflicts?: Note[] };
export type RepresentedStandalones = ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
type IngestOptions = {
  dry_run?: boolean;
  vocabulary?: z.input<typeof vocabularySchema>;
  representedStandalones?: RepresentedStandalones;
};

const batchSize = 1000;

function disposition(before: Row | undefined, input: unknown, source: number): Exclude<Outcome, 'removed' | 'refused'> {
  if (!before) return 'stored';
  if (before.deleted_at != null) return before.updated_by === source ? 'changed' : 'skipped_deleted';
  if (before.content_hash === canonical(input)) return 'unchanged';
  return before.updated_by === source ? 'changed' : 'conflicts';
}

function writes(outcome: Outcome): boolean {
  return outcome === 'stored' || outcome === 'changed';
}

function dayOf(row: Row | undefined): string | null {
  return typeof row?.day === 'string' ? row.day : null;
}

function enforceTime(start: string, end?: string, zone?: string, precision?: string) {
  for (const [index, value] of [start, end].entries()) {
    if (value === undefined || (index === 0 && precision === 'day')) continue;
    if (value === 'now' || (!zone && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value))) {
      throw new Refusal('Imported times require an offset, an explicit IANA zone, or a day with day precision');
    }
  }
}

function importedParent<ChildInput extends { source_key?: string }>(
  writer: Writer, key: string, input: unknown, kindId: number | undefined, fields: () => Row, childType: 'observation' | 'intake',
  children: ChildInput[], storeChild: (child: ChildInput, event: Row, old?: Row) => void,
  represented?: ReadonlyMap<string, readonly string[]>,
): ItemResults {
  const before = writer.existing('event', key);
  if (before && kindId !== undefined && before.kind_id !== kindId) {
    const existing = writer.catalog.get('event_kind', numberField(before, 'kind_id')).key;
    const incoming = writer.catalog.get('event_kind', kindId).key;
    throw new Refusal(`Source key ${key} belongs to a different kind (${existing}, received ${incoming})`);
  }
  const parentId = before ? numberField(before, 'id') : undefined;
  const parentColumn = childType === 'observation' ? 'event_id' : 'meal_event_id';
  const outcome = disposition(before, input, writer.actor.id);
  const incomingKeys = new Set<string>();
  const planned = children.map(child => {
    const childKey = child.source_key;
    if (childKey === undefined) throw new Refusal('An imported child requires source_key');
    if (incomingKeys.has(childKey)) throw new Refusal(`Imported child key ${childKey} occurs twice`);
    incomingKeys.add(childKey);
    const old = writer.existing(childType, childKey);
    if (old && (parentId === undefined || old[parentColumn] !== parentId)) {
      throw new Refusal(`Imported child ${childKey} is attached to a different parent`);
    }
    return { child, key: childKey, old };
  });
  if (outcome === 'skipped_deleted') {
    const day = dayOf(before);
    return {
      results: [{ type: 'event', count: outcome, day },
        ...planned.map(() => ({ type: childType, count: outcome, day }))],
    };
  }

  let event = before;
  if (writes(outcome)) {
    event = writer.storeImported('event', fields(), before);
  }
  if (!event) throw new Error('Imported event has no stored row');
  const id = numberField(event, 'id');
  const day = dayOf(event);
  const parentNote = outcome === 'conflicts' ? {
    record_type: 'event' as const, source_key: key, day, reason: 'The event was edited locally',
  } : undefined;
  const results: Result[] = [{ count: outcome, type: 'event', day, note: parentNote }];
  const conflicts: Note[] = [];
  let deletionId: string | undefined;
  const omit = (type: 'observation' | 'intake', row: Row, key: string, day: string | null, reason: string) => {
    if (row.updated_by !== writer.actor.id) {
      conflicts.push({ record_type: type, source_key: key, day, reason });
      return;
    }
    writer.store(type, { deleted_at: writer.at, deletion_id: deletionId ??= randomUUID(),
      import_run_id: writer.actor.runId ?? null }, row, 'delete');
    results.push({ count: 'removed', type, day });
  };

  for (const { child, key: childKey, old } of planned) {
    const count = disposition(old, child, writer.actor.id);
    if (writes(count)) storeChild(child, event, old);
    const note = count === 'conflicts' ? {
      record_type: childType, source_key: childKey, day, reason: `The child ${childType} was edited locally`,
    } : undefined;
    results.push({ count, type: childType, day, note });
    if (writes(count) || (count === 'unchanged' && old?.updated_by === writer.actor.id)) {
      for (const key of represented?.get(childKey) ?? []) {
        const row = writer.existing('observation', key);
        if (row && row.event_id === null && row.deleted_at === null) {
          omit('observation', row, key, dayOf(row), 'The source omitted a locally edited standalone observation');
        }
      }
    }
  }

  const omissions = writer.db.rows(childType, { [parentColumn]: id, source_id: writer.actor.id, deleted_at: null });
  for (const child of omissions) {
    const key = child.source_key;
    if (typeof key !== 'string' || incomingKeys.has(key)) continue;
    omit(childType, child, key, day, `The source omitted a locally edited child ${childType}`);
  }
  if (childType === 'intake' && day !== null) {
    writer.nutrition.mealTotals(id);
    writer.nutrition.day(day);
  }
  return { results, conflicts };
}

function importedEvent(writer: Writer, input: Event, key: string, represented?: ReadonlyMap<string, readonly string[]>): ItemResults {
  const kind = writer.catalog.match(input.kind, 'event_kind')?.entry;
  if (kind?.key === 'meal') {
    throw new Refusal('Import a meal as a meal item. The generic event form does not accept kind meal.');
  }
  const children = (input.observations ?? []).map(child => ({ ...child, basis: child.basis ?? input.basis }));
  return importedParent(writer, key, input, kind?.id, () => writer.eventFields(input), 'observation', children,
    (child, row, old) => {
      const event = { id: numberField(row, 'id'), basis: child.basis };
      writer.storeImported('observation', writer.observationFields(child, event), old);
    }, represented);
}

function resolveFood<T extends { food_key: string }>(writer: Writer, reference: T): Omit<T, 'food_key'> & { food_id: number } {
  const { food_key, ...input } = reference;
  const food = writer.existing('food', food_key);
  if (!food) {
    const source = writer.db.find('source', { id: writer.actor.id });
    throw new Refusal(`No food with source key "${food_key}" for source "${source?.key}". Import that food first.`);
  }
  return { ...input, food_id: numberField(food, 'id') };
}

function importedMeal(writer: Writer, input: Extract<ImportItem, { type: 'meal' }>['data'], key: string): ItemResults {
  const identity = { ...input, source_key: key };
  const lines = new Map(input.items.map(line => [line, 'food_key' in line ? resolveFood(writer, line) : line]));
  return importedParent(writer, key, identity, writer.catalog.need('meal', 'event_kind').entry.id,
    () => ({ ...writer.nutrition.mealHeader(writer, input, undefined, key), ...writer.provenance(identity) }),
    'intake', input.items, (child, row, before) => {
      const snapshot = 'food_key' in child && child.nutrients !== undefined
        ? { nutrients: child.nutrients, grams: child.grams } : undefined;
      writer.nutrition.storeLine(writer, numberField(row, 'id'), lines.get(child)!, { before, payload: child, snapshot });
    });
}

function applyImport(writer: Writer, raw: unknown, options: IngestOptions): ItemResults {
  rejectPrototypeKeys(raw);
  const item = importItem.parse(raw);
  writer.nutrition.clearCatalogue();
  const key = item.source_key;
  if ('source_key' in item.data && item.data.source_key !== undefined && item.data.source_key !== key) {
    throw new Refusal('Mismatched source keys');
  }
  if (item.type === 'food') {
    if (item.data.id !== undefined) throw new Refusal('Imported foods are identified by source_key, not id');
    const input = { ...item.data, source_key: key };
    const resolved: FoodInput = input.kind === 'recipe' ? { ...input, ingredients: input.ingredients.map(ingredient =>
      'food_key' in ingredient ? resolveFood(writer, ingredient) : ingredient) } : input;
    const before = writer.existing('food', key);
    const count = disposition(before, input, writer.actor.id);
    if (writes(count)) {
      const saved = writer.nutrition.save(writer, resolved, { before, payload: input });
      writer.nutrition.validateFoods([numberField(saved, 'id')]);
    }
    const note = count === 'conflicts' ? {
      record_type: 'food' as const, source_key: key, day: null, reason: 'The food was edited locally',
    } : undefined;
    return { results: [{ type: 'food', count, day: null, note }] };
  }
  if (item.type === 'meal') {
    if (item.data.at !== undefined) enforceTime(item.data.at, undefined, item.data.tz);
    return importedMeal(writer, item.data, key);
  }
  if (item.type === 'event') {
    enforceTime(item.data.start, item.data.end, item.data.tz, item.data.time_precision);
    return importedEvent(writer, { ...item.data, source_key: key }, key, options.representedStandalones?.get(key));
  }

  const input = { ...item.data, source_key: key };
  enforceTime(input.at, undefined, input.tz, input.time_precision);
  const before = writer.existing('observation', key);
  if (before && before.event_id !== null) throw new Refusal(`Imported observation ${key} is attached to a different parent`);
  const count = disposition(before, input, writer.actor.id);
  const after = writes(count) ? writer.storeImported('observation', writer.observationFields(input), before) : before;
  const day = dayOf(after);
  const note = count === 'conflicts' ? {
    record_type: 'observation' as const, source_key: key, day, reason: 'The observation was edited locally',
  } : undefined;
  return { results: [{ count, type: 'observation', day, note }] };
}

const refusalShape = z.object({
  type: z.enum(['observation', 'event', 'food', 'meal']),
  source_key: z.unknown().optional(),
  data: z.unknown().optional(),
});
const refusalTimes = z.object({
  start: z.unknown().optional(), at: z.unknown().optional(), tz: z.unknown().optional(),
  time_precision: z.unknown().optional(), observations: z.unknown().optional(),
  day: z.unknown().optional(), items: z.unknown().optional(),
});

function refusal(writer: Writer, raw: unknown, error: Refusal | z.ZodError): ItemResults {
  const item = refusalShape.safeParse(raw).data;
  const data = refusalTimes.safeParse(item?.data).data;
  const start = item?.type === 'event' ? data?.start : item?.type === 'meal' ? data?.day ?? data?.at : data?.at;
  const zone = typeof data?.tz === 'string' ? data.tz : undefined;
  const precision = item?.type === 'meal' && data?.day !== undefined ? 'day' : z.enum(['exact', 'approx', 'day']).safeParse(data?.time_precision).data;
  let day: string | null = null;
  if (typeof start === 'string') {
    try {
      enforceTime(start, undefined, zone, precision);
      day = writer.standaloneTime({ at: start, tz: zone, time_precision: precision }).day;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  const reason = error instanceof z.ZodError
    ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    : error.message;
  const key = typeof item?.source_key === 'string' ? item.source_key : null;
  const type = item?.type === 'meal' ? 'event' : item?.type;
  const note = { record_type: type ?? null, source_key: key, day, reason };
  const results: Result[] = type ? [{ count: 'refused', type, day }] : [];
  if (item?.type === 'event' && Array.isArray(data?.observations)) {
    for (let index = 0; index < data.observations.length; index++) {
      results.push({ count: 'refused', type: 'observation', day });
    }
  }
  if (item?.type === 'meal' && Array.isArray(data?.items)) {
    for (const _ of data.items) results.push({ count: 'refused', type: 'intake', day });
  }
  return { results, refused: note };
}

async function batches(
  items: AsyncIterable<unknown>, apply: (items: unknown[]) => void,
): Promise<void> {
  let batch: unknown[] = [];
  for await (const item of items) {
    batch.push(item);
    if (batch.length === batchSize) {
      apply(batch);
      batch = [];
    }
  }
  if (batch.length > 0) apply(batch);
}

export async function ingest(
  rawSource: AdapterSource, items: AsyncIterable<unknown>,
  options: IngestOptions = {},
  live = openServiceDatabase(),
) {
  let preview: ServiceDatabase | undefined;
  try {
    const source = adapterSource.parse(rawSource);
    const vocabulary = options.vocabulary === undefined ? undefined : vocabularySchema.parse(options.vocabulary);
    if (options.dry_run) preview = await live.previewCopy();
    const db = preview ?? live;
    const now = new Date();
    const counts = new Map<string, Count>();
    const refused: Note[] = [];
    const conflicts: Note[] = [];
    const summarize = (batch: ItemResults[]) => {
      for (const item of batch) {
        if (item.refused) refused.push(item.refused);
        if (item.conflicts) conflicts.push(...item.conflicts);
        for (const result of item.results) {
          const key = `${result.type}:${result.day}`;
          const count = counts.get(key) ?? {
            record_type: result.type, day: result.day,
            stored: 0, changed: 0, unchanged: 0, removed: 0, skipped_deleted: 0, conflicts: 0, refused: 0,
          };
          count[result.count]++;
          counts.set(key, count);
          if (result.note) conflicts.push(result.note);
        }
      }
    };
    const begin = (file: VocabularyFile | undefined) => {
      const known = db.find('source', { key: source.key });
      if (known && known.kind !== 'adapter') throw new Refusal(`Source key ${source.key} is reserved`);
      const actor = known ?? db.add('source', { ...source, kind: 'adapter' });
      const id = numberField(actor, 'id');
      const run = db.add('import_run', { source_id: id, started_at: now.toISOString(), dry_run: Number(options.dry_run ?? false) });
      const writer = new Writer(db, { id, runId: numberField(run, 'id') }, now);
      if (file) writer.addVocabulary(file);
      return { id, runId: numberField(run, 'id') };
    };
    const apply = (actor: { id: number; runId: number }, batch: unknown[]) => {
      const writer = new Writer(db, actor, now);
      return batch.map(raw => {
        try {
          return db.checkpoint(() => applyImport(writer, raw, options));
        } catch (error) {
          if (error instanceof Refusal || error instanceof z.ZodError) return refusal(writer, raw, error);
          throw error;
        }
      });
    };
    const finish = (runId: number, error: string | null) => {
      for (const count of counts.values()) db.add('import_run_day', { ...count, run_id: runId });
      db.update('import_run', runId, {
        finished_at: new Date().toISOString(), error, refused_items: refused.length, conflicts: conflicts.length,
      });
    };

    if (!options.dry_run) db.preImportBackup();
    const actor = db.atomic(() => begin(vocabulary));
    try {
      await batches(items, batch => summarize(db.atomic(() => apply(actor, batch))));
    } catch (error) {
      db.atomic(() => finish(actor.runId, error instanceof Error ? error.message : String(error)));
      throw error;
    }

    db.atomic(() => finish(actor.runId, null));
    return { counts: Array.from(counts.values()), refused, conflicts };
  } finally {
    try {
      preview?.close();
    } finally {
      live.close();
    }
  }
}
