import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Catalog } from './catalog.ts';
import { numberField, textField, type Row, type ServiceDatabase } from './db.ts';
import {
  amendInput, canonical, contextInput, contextKind, defineInput, findVocabularyInput, getRecordsInput, overviewInput, queryInput, recordInput,
  objectJson, recordType, rejectPrototypeKeys, Refusal, requestHash, targetBody, type AmendInput, type Child, type ContextInput, type Event,
  findFoodsInput, logIntakeInput, saveFoodInput, type Observation, type RecordType,
} from './input.ts';
import { mealSlotKey, Nutrition, slotIn } from './nutrition.ts';
import { enteredNutrients, readSupplement } from './nutrients.ts';
import { runQuery } from './query.ts';
import {
  canonicalZone, isDay, localDay, localMidnight, recordTime, resolveTime, storedWall, timeFields,
  type Precision, type ResolvedTime, type StoredTime, type TimeSettings,
} from './time.ts';
import { toCanonical, toDisplay } from './units.ts';
import { matchKey, type VocabularyFile } from './vocabulary.ts';

type StoredType = 'observation' | 'event' | 'food' | 'intake';
type StoredName = StoredType | 'context_item';
type Change = AmendInput['changes'][number];
type ContextItem = ContextInput['items'][number];
type ContextBodyItem = Extract<ContextItem, { body: unknown }>;
type ObservationPatch = NonNullable<Extract<Change, { type: 'observation' }>['set']>;
type EventPatch = NonNullable<Extract<Change, { type: 'event' }>['set']>;
type Actor = { id: number; runId?: number; requestKey?: string };
type Operation = 'insert' | 'update' | 'delete' | 'restore';
type WriteControls = { request_key?: string; dry_run?: boolean };

function normalizedRequestHash({ request_key, dry_run, ...args }: WriteControls): string {
  return requestHash(args);
}

const timeColumns = ['start_utc', 'end_utc', 'start_offset_min', 'end_offset_min', 'tz_assumed', 'time_precision', 'day'] as const;
const inheritedColumns = ['parent_start', 'parent_end', 'parent_start_offset', 'parent_end_offset',
  'parent_assumed', 'parent_precision', 'parent_day'] as const;
const pageCursor = z.strictObject({ order: z.string().min(1), id: z.int().positive(), type: recordType });

function json(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : null;
}

function withoutHash(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'content_hash'));
}

const jsonObject = z.record(z.string(), z.unknown());

function replayReceipt(value: unknown) {
  const receipt = jsonObject.parse(value);
  if (Array.isArray(receipt.foods)) receipt.foods = receipt.foods.map(withoutHash);
  if (Array.isArray(receipt.meals)) receipt.meals = receipt.meals.map((value: unknown) => {
    const meal = jsonObject.parse(value);
    return { ...meal, items: z.array(z.unknown()).parse(meal.items).map(withoutHash) };
  });
  if (Array.isArray(receipt.changes)) receipt.changes = receipt.changes.map((value: unknown) => {
    const change = jsonObject.parse(value);
    if ('backfill' in change) return change;
    return { ...change, before: withoutHash(change.before), after: withoutHash(change.after) };
  });
  return receipt;
}

function mealAttributes(attributes: unknown): unknown {
  const slot = slotIn(attributes);
  return slot === undefined ? attributes : { ...objectJson.parse(attributes), slot: mealSlotKey(slot) };
}

function body(row: Row) {
  const parsed = z.object({ key: z.string(), value: z.json() }).safeParse(json(row.body));
  return parsed.success ? parsed.data : undefined;
}

function dayStartHour(db: ServiceDatabase): number {
  const hour = Number(db.find('setting', { key: 'day_start_hour' })?.value ?? NaN);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('Installation has no valid day_start_hour');
  return hour;
}

function timeSetting(db: ServiceDatabase): TimeSettings & { zoneId: number } {
  const [current, extra] = db.openContext('profile', 'time_zone');
  const zone = current && body(current)?.value;
  if (!current || extra || typeof zone !== 'string' || !canonicalZone(zone)) {
    throw new Refusal('The installation needs one open time_zone profile with an IANA zone');
  }
  return { zone, dayStartHour: dayStartHour(db), zoneId: numberField(current, 'id') };
}

function inputTime<T>(convert: () => T): T {
  try {
    return convert();
  } catch (error) {
    if (error instanceof RangeError) throw new Refusal(error.message);
    throw error;
  }
}

function typedPrecision(row: Row): Precision {
  if (row.time_precision === 'exact' || row.time_precision === 'approx' || row.time_precision === 'day') return row.time_precision;
  throw new Error('Record has invalid time precision');
}

function storedInstant(iso: string, offset: number, assumed: boolean): ResolvedTime {
  return { instant: Date.parse(iso), offset, assumed };
}

function checkBounds(low: unknown, high: unknown): void {
  if (typeof low === 'number' && typeof high === 'number' && low > high) {
    throw new Refusal('Lower reference bound exceeds upper reference bound');
  }
}

function checkTextUnit(metric: string, unit: string, reported: string | undefined): void {
  if (reported !== undefined && reported !== unit) {
    throw new Refusal(`Text metric ${metric} requires unit ${unit}. Use that unit or omit it.`);
  }
}

function reportedBounds(input?: Child) {
  if (input === undefined || (input.ref_low === undefined && input.ref_high === undefined)) return {};
  return {
    reported_ref_unit: input.unit ?? null,
    ...(input.ref_low === undefined ? {} : { reported_ref_low: input.ref_low }),
    ...(input.ref_high === undefined ? {} : { reported_ref_high: input.ref_high }),
  };
}

function decodedRows(row: Row) {
  const { _order, content_hash, attributes, ...fields } = row;
  return attributes !== undefined ? { ...fields, attributes: json(attributes) } : fields;
}

function exposeObservation(row: Row, catalog: Catalog, display: boolean) {
  const metric = catalog.get('metric', numberField(row, 'metric_id'));
  const canonical = textField(metric.row, 'unit');
  let unit = display && typeof metric.row.display_unit === 'string' ? metric.row.display_unit : canonical;
  const { parent_start, parent_end, parent_start_offset, parent_end_offset, parent_assumed, parent_precision, parent_day,
    parent_kind, _order, content_hash, value_num, value_text, ref_low, ref_high, ...fields } = row;
  const convert = (value: unknown) => typeof value === 'number' ? toDisplay(value, canonical, unit, metric.conversions) : null;
  const [value, low, high] = [value_num, ref_low, ref_high].map(convert);
  const fallback = [value, low, high].some(number => typeof number === 'number' && !Number.isFinite(number));
  if (fallback) unit = canonical;
  const times = row.event_id !== null && parent_start !== undefined
    ? Object.fromEntries(timeColumns.map((column, index) => {
      const parent = inheritedColumns[index];
      return [column, parent ? row[parent] : null];
    }))
    : {};
  return {
    ...fields,
    ...times,
    metric: metric.key,
    value: typeof value_text === 'string' ? value_text : fallback ? value_num : value,
    unit,
    ref_low: fallback ? ref_low : low,
    ref_high: fallback ? ref_high : high,
  };
}

const contextBodyLimit = 8 * 1024;

function checkContextSize(field: string, value: string): void {
  if (Buffer.byteLength(value) > contextBodyLimit) {
    throw new Refusal(`Context ${field} must be at most ${contextBodyLimit} bytes as JSON`);
  }
}

function exposeContext(row: Row) {
  const { _order, body, ...fields } = row;
  return { ...fields, body: json(body) };
}

function rowWithSource(row: Row, db: ServiceDatabase): Row {
  const source = db.find('source', { id: row.source_id ?? null });
  const updatedBy = db.find('source', { id: row.updated_by ?? null });
  return { ...row, source: source?.key ?? null, updated_by_source: updatedBy?.key ?? null };
}

export class Writer {
  readonly db: ServiceDatabase;
  readonly catalog: Catalog;
  readonly nutrition: Nutrition;
  readonly now: Date;
  readonly at: string;
  readonly actor: Actor;
  #settings?: TimeSettings;

  constructor(db: ServiceDatabase, actor: Actor, now: Date) {
    this.db = db;
    this.catalog = new Catalog(db);
    this.nutrition = new Nutrition(db, this.catalog);
    this.now = now;
    this.at = now.toISOString();
    this.actor = actor;
  }

  get settings(): TimeSettings {
    return this.#settings ??= timeSetting(this.db);
  }

  log(table: string, id: number, op: Operation, before: unknown, after: unknown): void {
    this.db.add('change_log', {
      at: this.at,
      source_id: this.actor.id,
      request_key: this.actor.requestKey ?? null,
      tbl: table,
      row_id: id,
      op,
      before: before === null ? null : canonical(before),
      after: after === null ? null : canonical(after),
    });
  }

  addVocabulary(file: VocabularyFile) {
    const added: Array<{ kind: 'metric' | 'event_kind' | 'meal_slot'; key: string }> =
      this.catalog.define(file, this.at, (vocab, id, before, after) =>
        this.log(vocab, id, 'insert', before, after), true).map(({ vocab, key }) => ({ kind: vocab, key }));
    for (const slot of file.meal_slots) {
      if (this.db.find('meal_slot', { key: slot.key })) continue;
      const id = this.db.addMealSlot(slot.key, slot.nominal_local_time);
      this.log('meal_slot', id, 'insert', null, slot);
      added.push({ kind: 'meal_slot', key: slot.key });
    }
    const addedKeys = new Set(added.map(({ kind, key }) => `${kind}:${key}`));
    const requested = [
      ...file.metrics.map(({ key }) => ({ kind: 'metric' as const, key })),
      ...file.event_kinds.map(({ key }) => ({ kind: 'event_kind' as const, key })),
      ...file.meal_slots.map(({ key }) => ({ kind: 'meal_slot' as const, key })),
    ];
    const skipped = requested.filter(({ kind, key }) => !addedKeys.has(`${kind}:${key}`));
    return { added, skipped };
  }

  store(table: StoredName, fields: Row, before?: Row, op: Operation = before ? 'update' : 'insert',
    storeParts?: (row: Row) => void): Row {
    const snapshot = (row: Row) => {
      const { content_hash, ...publicFields } = row;
      if (table === 'food') return this.nutrition.foodSnapshot(publicFields);
      if (table === 'intake') return this.nutrition.intakeSnapshot(publicFields);
      return publicFields;
    };
    const previous = before ? snapshot(before) : null;
    const update = { ...fields, updated_at: this.at, updated_by: this.actor.id };
    const row = before
      ? this.db.update(table, numberField(before, 'id'), update)
      : this.db.add(table, { ...update, source_id: this.actor.id, created_at: this.at });
    storeParts?.(row);
    this.log(table, numberField(row, 'id'), op, previous, snapshot(row));
    return row;
  }

  storeImported(table: StoredType, fields: Row, before?: Row, storeParts?: (row: Row) => void): Row {
    if (before?.deleted_at != null) {
      return this.store(table, { ...fields, deleted_at: null, deletion_id: null }, before, 'restore', storeParts);
    }
    return this.store(table, fields, before, undefined, storeParts);
  }

  existing(type: StoredType, key: string | undefined): Row | undefined {
    return key === undefined ? undefined : this.db.find(type, { source_id: this.actor.id, source_key: key });
  }

  provenance(item: { source_key?: string }): Row {
    return {
      source_key: item.source_key ?? null,
      content_hash: item.source_key === undefined ? null : canonical(item),
      import_run_id: this.actor.runId ?? null,
    };
  }

  eventFields(input: Event): Row {
    const { entry } = this.catalog.need(input.kind, 'event_kind');
    const attributes = input.attributes === undefined ? undefined : objectJson.parse(input.attributes);
    const slot = entry.key === 'meal' ? slotIn(attributes) : undefined;
    const time = slot === undefined ? undefined : this.db.find('meal_slot', { key: slot })?.nominal_local_time;
    return {
      ...this.provenance(input),
      ...inputTime(() => recordTime({
        start: input.start, end: input.end, tz: input.tz, precision: input.time_precision,
        nominal: typeof time === 'string' ? time : undefined,
      }, this.settings, this.now)),
      kind_id: entry.id,
      basis: input.basis,
      attributes: input.attributes === undefined ? null : canonical(input.attributes),
      note: input.note ?? null,
    };
  }

  observationFields(input: Child | Observation, event?: { id: number | null; basis: string }): Row {
    const match = this.catalog.need(input.metric, 'metric');
    const metric = match.entry;
    if (metric.row.category === 'nutrient') throw new Refusal(`Nutrient metric ${metric.key} only accepts intake records. For a lab result, use find_vocabulary with category "lab".`);
    const unit = textField(metric.row, 'unit');
    const conversion = { factor: match.factor, summed: metric.row.daily_reducer === 'sum' };
    const convert = (value: number | undefined) =>
      value === undefined ? null : toCanonical(value, input.unit, unit, metric.conversions, conversion);
    const numeric = typeof input.value === 'number';
    if (numeric !== (metric.row.value_type === 'number')) throw new Refusal(`Wrong value type for ${metric.key}`);
    if (!numeric) checkTextUnit(metric.key, unit, input.unit);
    if (!numeric && (input.qualifier || input.ref_low !== undefined || input.ref_high !== undefined)) {
      throw new Refusal(`Text metric ${metric.key} does not accept a qualifier or numeric bounds`);
    }
    const value = typeof input.value === 'number' ? convert(input.value) : null;
    const low = convert(input.ref_low);
    const high = convert(input.ref_high);
    checkBounds(low, high);

    const times = 'at' in input && typeof input.at === 'string' ? this.standaloneTime(input) : {};
    const basis = input.basis ?? event?.basis;
    if (basis === undefined) throw new Refusal('Observation requires a basis');
    return {
      ...this.provenance(input), ...times,
      metric_id: metric.id, event_id: event?.id ?? null,
      value_num: value, value_text: typeof input.value === 'string' ? input.value : null,
      qualifier: input.qualifier ?? null, reported_value: input.reported_value ?? null,
      reported_unit: input.unit ?? null, reported_name: input.reported_name ?? null,
      ref_low: low, ref_high: high, ref_text: input.ref_text ?? null, flag: input.flag ?? null,
      basis, note: input.note ?? null,
    };
  }

  standaloneTime(observation: Pick<Observation, 'at' | 'tz' | 'time_precision'>): StoredTime {
    return inputTime(() => recordTime({
      start: observation.at, tz: observation.tz, precision: observation.time_precision,
    }, this.settings, this.now));
  }

  reentry(type: StoredType, item: { source_key?: string }, parent: number | null = null): Row | undefined {
    const row = this.existing(type, item.source_key);
    if (!row) return;
    if (row.deleted_at != null) throw new Refusal(`Source key ${item.source_key} is deleted. Use amend with restore: true.`);
    const wrongParent = (type === 'observation' && row.event_id !== parent) ||
      (type === 'intake' && row.meal_event_id !== parent);
    if (row.content_hash !== canonical(item) || wrongParent) {
      throw new Refusal(`Source key ${item.source_key} already has different contents. Use amend to correct it.`);
    }
    return row;
  }

  observation(input: Child | Observation, parent?: Row): { row: Row; input?: Child } {
    const event = parent ? { id: numberField(parent, 'id'), basis: textField(parent, 'basis') } : undefined;
    const existing = this.reentry('observation', input, event?.id ?? null);
    return existing ? { row: existing } : { row: this.store('observation', this.observationFields(input, event)), input };
  }

  observationParent(id: number): Row {
    const event = this.db.find('live_event', { id });
    if (!event) throw new Refusal(`No live event with id ${id}`);
    return event;
  }

  event(input: Event) {
    const existing = this.reentry('event', input);
    const event = existing ?? this.store('event', this.eventFields(input));
    const id = numberField(event, 'id');
    const observations: { row: Row; input?: Child }[] = existing
      ? this.db.eventObservations(id, 200).map(row => ({ row }))
      : (input.observations ?? []).map(child => this.observation(child, event));
    const instant = Date.parse(textField(event, 'start_utc'));
    const nearby = existing ? undefined : this.db.nearbyEvent(numberField(event, 'kind_id'),
      new Date(instant - 120_000).toISOString(), new Date(instant + 120_000).toISOString(), id);
    return {
      event,
      observations,
      warning: nearby ? { code: 'possible_duplicate', id, other_id: numberField(nearby, 'id') } : undefined,
    };
  }

  expose(type: StoredType, row: Row, parent?: Row) {
    if (type === 'food') return this.nutrition.showFood(row);
    if (type === 'intake') return this.nutrition.showIntake(row);
    const stored = rowWithSource(row, this.db);
    if (type === 'event') {
      return { ...decodedRows(stored), kind: this.catalog.get('event_kind', numberField(row, 'kind_id')).key };
    }
    if (parent) for (const column of timeColumns) stored[column] = parent[column] ?? null;
    return exposeObservation(stored, this.catalog, false);
  }

  #mealNominal(slot: string | undefined): string {
    const time = slot && this.db.find('meal_slot', { key: matchKey(slot) })?.nominal_local_time;
    return typeof time === 'string' && time ? time : '12:00';
  }

  #amendedTimes(before: Row, change: { start?: string; end?: string | null; tz?: string },
    meal?: { nominal: string; slotChanged: boolean }): StoredTime {
    if (change.tz !== undefined && change.start === undefined && typeof change.end !== 'string') {
      throw new Refusal('Supply a timestamp in the same amendment when changing tz, or omit tz');
    }
    return inputTime(() => {
      const zone = change.tz ?? this.settings.zone;
      const precision = typedPrecision(before);
      const priorStart = textField(before, 'start_utc');
      const priorOffset = numberField(before, 'start_offset_min');
      const priorEnd = typeof before.end_utc === 'string' ? before.end_utc : undefined;
      const priorEndOffset = typeof before.end_offset_min === 'number' ? before.end_offset_min : undefined;
      const priorAssumed = before.tz_assumed === 1;
      const originalDay = textField(before, 'day');
      const startValue = change.start ?? (meal?.slotChanged ? originalDay : undefined);
      const endValue = change.end;

      let start = storedInstant(priorStart, priorOffset, priorAssumed);
      if (startValue !== undefined) {
        if (precision === 'day' && !isDay(startValue)) throw new RangeError('Day precision requires a YYYY-MM-DD start');
        const value = precision === 'day' ? `${startValue}T${meal?.nominal ?? storedWall(priorStart, priorOffset).slice(11)}` : startValue;
        start = resolveTime(value, zone, this.now);
      }
      const end = typeof endValue === 'string' ? resolveTime(endValue, zone, this.now)
        : endValue !== null && priorEnd && priorEndOffset !== undefined ? storedInstant(priorEnd, priorEndOffset, priorAssumed) : undefined;
      return timeFields(start, end, precision, this.settings, precision === 'day' ? (startValue ?? originalDay) : undefined);
    });
  }

  #eventPatch(before: Row, input: EventPatch): Row {
    const fields: Row = {};
    const isMeal = this.catalog.get('event_kind', numberField(before, 'kind_id')).key === 'meal';
    const attributes = isMeal ? mealAttributes(input.attributes) : input.attributes;
    let meal: { nominal: string; slotChanged: boolean } | undefined;
    if (isMeal && before.time_precision === 'day') {
      const prior = slotIn(json(before.attributes));
      const slot = attributes === undefined ? prior : slotIn(attributes);
      meal = { nominal: this.#mealNominal(slot), slotChanged: slot !== prior };
    }
    if (input.start !== undefined || input.end !== undefined || input.tz !== undefined || meal?.slotChanged) {
      Object.assign(fields, this.#amendedTimes(before, input, meal));
    }
    if (attributes !== undefined) fields.attributes = attributes === null ? null : canonical(attributes);
    if (input.basis !== undefined) fields.basis = input.basis;
    if (input.note !== undefined) fields.note = input.note;
    return fields;
  }

  #observationPatch(before: Row, input: ObservationPatch): Row {
    const metric = this.catalog.get('metric', numberField(before, 'metric_id'));
    const numeric = metric.row.value_type === 'number';
    const unit = textField(metric.row, 'unit');
    if (!numeric) checkTextUnit(metric.key, unit, input.unit);
    const convert = (value: number | null) => value === null ? null : toCanonical(value, input.unit, unit,
      metric.conversions, { summed: metric.row.daily_reducer === 'sum' });
    const fields: Row = {};
    if (input.value !== undefined) {
      if ((typeof input.value === 'number') !== numeric) throw new Refusal(`Wrong value type for ${metric.key}`);
      fields.value_num = typeof input.value === 'number' ? convert(input.value) : null;
      fields.value_text = typeof input.value === 'string' ? input.value : null;
      fields.reported_value = input.reported_value ?? null;
      fields.reported_unit = input.unit ?? null;
      fields.qualifier = input.qualifier ?? null;
    }
    if (!numeric && (input.qualifier || typeof input.ref_low === 'number' || typeof input.ref_high === 'number')) {
      throw new Refusal(`Text metric ${metric.key} does not accept a qualifier or numeric bounds`);
    }
    if (input.ref_low !== undefined) fields.ref_low = convert(input.ref_low);
    if (input.ref_high !== undefined) fields.ref_high = convert(input.ref_high);
    checkBounds(fields.ref_low !== undefined ? fields.ref_low : before.ref_low,
      fields.ref_high !== undefined ? fields.ref_high : before.ref_high);
    for (const field of ['reported_value', 'qualifier', 'ref_text', 'flag', 'basis', 'note'] as const) {
      if (input[field] !== undefined) fields[field] = input[field];
    }
    if (input.at !== undefined || input.tz !== undefined) {
      if (before.event_id !== null) throw new Refusal('A child observation inherits its time. Amend its parent event.');
      Object.assign(fields, this.#amendedTimes(before, { start: input.at, tz: input.tz }));
    }
    return fields;
  }

  amend(change: Change) {
    if (change.type === 'context') return this.#amendContext(change);
    const before = this.db.find(change.type, { id: change.id });
    if (!before) throw new Refusal(`No ${change.type} with id ${change.id}`);
    const parentId = before.event_id ?? before.meal_event_id;
    const parent = typeof parentId === 'number' ? this.db.find('event', { id: parentId }) : undefined;
    if (change.type === 'food') {
      if (change.backfill) {
        return { type: change.type, id: change.id, backfill: this.nutrition.backfill(this, before, change.backfill) };
      }
      const previous = this.nutrition.showFood(before);
      const after = this.store('food', { archived_at: change.set?.archived ? before.archived_at ?? this.at : null }, before);
      return { type: change.type, id: change.id, before: previous, after: this.nutrition.showFood(after) };
    }
    if (change.set) {
      if (before.deleted_at !== null) throw new Refusal('Restore the deleted record before editing it');
      if (change.type === 'intake') {
        if (Object.keys(change.set).length === 0) throw new Refusal('An amendment must set at least one field');
        const previous = this.nutrition.showIntake(before);
        const after = this.nutrition.patchIntake(this, before, change.set);
        return { type: change.type, id: change.id, before: previous, after: this.nutrition.showIntake(after) };
      }
      const fields = change.type === 'event' ? this.#eventPatch(before, change.set) : this.#observationPatch(before, change.set);
      if (Object.keys(fields).length === 0) throw new Refusal('An amendment must set at least one field');
      const after = this.store(change.type, fields, before);
      return { type: change.type, id: change.id, before: this.expose(change.type, before, parent),
        after: this.expose(change.type, after, parent) };
    }

    const restoring = change.restore === true;
    if (restoring === (before.deleted_at === null)) throw new Refusal(restoring ? 'Record is already live' : 'Record is already deleted');
    if (restoring && parent && parent.deleted_at !== null) throw new Refusal('Restore the parent event before this child');
    const deletion = { deleted_at: restoring ? null : this.at, deletion_id: restoring ? null : randomUUID() };
    const action = restoring ? 'restore' : 'delete';
    const after = this.store(change.type, deletion, before, action);
    const children: Record<string, { count: number; ids: number[]; truncated: boolean }> = {};
    if (change.type === 'event') {
      for (const [table, column] of [['observation', 'event_id'], ['intake', 'meal_event_id']] as const) {
        const rows = this.db.rows(table, restoring
          ? { [column]: change.id, deletion_id: before.deletion_id ?? null }
          : { [column]: change.id, deleted_at: null });
        const affected = [];
        for (const child of rows) {
          if (restoring && child.deleted_at === null) continue;
          this.store(table, deletion, child, action);
          affected.push(numberField(child, 'id'));
        }
        if (table === 'observation' || affected.length > 0 || before.kind_id === this.catalog.need('meal', 'event_kind').entry.id) {
          children[table] = { count: affected.length, ids: affected.slice(0, 100), truncated: affected.length > 100 };
        }
      }
    }
    return {
      type: change.type, id: change.id, before: this.expose(change.type, before, parent), after: this.expose(change.type, after, parent),
      ...(change.type === 'event' ? { children } : {}),
    };
  }

  #amendContext(change: Extract<Change, { type: 'context' }>) {
    const before = this.db.find('context_item', { id: change.id });
    if (!before) throw new Refusal(`No context item with id ${change.id}`);
    const restoring = change.restore === true;
    if (restoring === (before.deleted_at === null)) throw new Refusal(restoring ? 'Record is already live' : 'Record is already deleted');
    const profile = before.kind === 'profile' ? body(before) : undefined;
    if (before.valid_to === null && profile?.key === 'time_zone') {
      if (!restoring) throw new Refusal('Replace the open time_zone instead of deleting it');
      if (this.db.openContext('profile', 'time_zone').length > 0) {
        throw new Refusal('End the open profile for time_zone before restoring this item');
      }
    }
    if (restoring) this.#checkContextOverlap(before, change.id);
    const deletion = { deleted_at: restoring ? null : this.at, deletion_id: restoring ? null : randomUUID() };
    const after = this.store('context_item', deletion, before, restoring ? 'restore' : 'delete');
    return { type: change.type, id: change.id, before: this.#context(before), after: this.#context(after) };
  }

  #context(row: Row) {
    return exposeContext(rowWithSource(row, this.db));
  }

  #target(input: Extract<ContextBodyItem, { kind: 'target' }>['body']) {
    if (input.min === undefined && input.max === undefined) throw new Refusal('A target needs a minimum or maximum');
    const { entry, factor } = this.catalog.need(input.metric, 'metric');
    if (entry.row.value_type !== 'number') throw new Refusal(`Use a numeric metric for target ${entry.key}`);
    const unit = textField(entry.row, 'unit');
    const bound = (value: number) => toCanonical(value, input.unit, unit, entry.conversions,
      { factor, summed: entry.row.daily_reducer === 'sum' });
    const min = input.min === undefined ? undefined : bound(input.min);
    const max = input.max === undefined ? undefined : bound(input.max);
    if (min !== undefined && max !== undefined && min > max) throw new Refusal('Target minimum exceeds maximum');
    return { metric: entry.key, unit, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
  }

  #supplement(input: Extract<ContextBodyItem, { kind: 'supplement' }>['body']) {
    if (!matchKey(input.name)) throw new Refusal('Provide a nonblank supplement name');
    const { nutrients, ...daily } = input;
    if (nutrients === undefined) return daily;
    const entries = enteredNutrients(this.catalog, nutrients, input.basis, true);
    return { ...daily, nutrients: Object.fromEntries(entries.map(nutrient => {
      const metric = this.catalog.get('metric', nutrient.metric_id);
      return [metric.key, { value: nutrient.amount, unit: textField(metric.row, 'unit'), basis: nutrient.basis,
        reported_value: nutrient.reported_value, reported_unit: nutrient.reported_unit }];
    })) };
  }

  #liveContext(id: number, kind?: ContextItem['kind']) {
    const row = this.db.find('context_item', { id, deleted_at: null });
    if (!row) throw new Refusal(`No live context item with id ${id}`);
    if (kind !== undefined && row.kind !== kind) throw new Refusal('A context item cannot change its kind');
    return row;
  }

  #checkContextOverlap(fields: Row, id: number | null) {
    const { kind } = fields;
    if (kind === 'supplement') {
      const from = textField(fields, 'valid_from');
      const to = fields.valid_to;
      if (to === from) return;
      const name = readSupplement(fields).name;
      const key = matchKey(name);
      const other = this.db.supplementItems(from, null).find(row => row.id !== id &&
        (typeof to !== 'string' || textField(row, 'valid_from') < to) && matchKey(readSupplement(row).name) === key);
      if (other) {
        const overlap = `The supplement ${name} overlaps context item ${numberField(other, 'id')}`;
        if (id === null && other.valid_from === from && typeof other.valid_to === 'string') {
          throw new Refusal(`${overlap}. To correct the ended item, delete it and state it again with start day ${from} and end day ${other.valid_to}.`);
        }
        throw new Refusal(overlap);
      }
      return;
    }
    if (kind !== 'target' && kind !== 'profile') return;
    const key = kind === 'target' ? targetBody.parse(json(fields.body)).metric : body(fields)?.key;
    if (!key || (kind === 'profile' && key === 'time_zone')) return;
    const from = textField(fields, 'valid_from');
    const to = fields.valid_to === null ? null : textField(fields, 'valid_to');
    const other = this.db.overlappingContext(kind, key, from, to, id);
    if (other) throw new Refusal(`The ${kind} for ${key} overlaps context item ${numberField(other, 'id')}`);
  }

  setContext(item: ContextItem) {
    if (!('body' in item)) {
      const old = this.#liveContext(item.id, item.kind);
      if (old.kind === 'profile' && body(old)?.key === 'time_zone') {
        throw new Refusal('A time_zone edit by id can change only its note. Set a new item to change the zone.');
      }
      if (item.valid_to !== null && item.valid_to < textField(old, 'valid_from')) {
        throw new Refusal('Set valid_from on or before valid_to');
      }
      this.#checkContextOverlap({ ...old, valid_to: item.valid_to }, item.id);
      return { item: this.#context(this.store('context_item', { valid_to: item.valid_to }, old)) };
    }
    const old = item.id === undefined ? undefined : this.#liveContext(item.id, item.kind);
    if (old && item.kind === 'supplement') {
      throw new Refusal('State the supplement again under the same name with the day the change starts. For a mistaken entry, delete it and state it again.');
    }
    const profile = item.kind === 'profile' ? item.body : undefined;
    const before = profile && old ? body(old) : undefined;
    if (old && profile && before?.key !== profile.key) {
      throw new Refusal('A profile item cannot change its key. Create a new item for a different key.');
    }
    const isZone = profile?.key === 'time_zone';
    if (typeof item.note === 'string') checkContextSize('note', JSON.stringify(item.note));
    if (old && isZone) {
      const spelling = (value: unknown) => typeof value === 'string' ? canonicalZone(value) ?? value : value;
      if (item.note === undefined || item.valid_from !== undefined || item.valid_to !== undefined ||
          canonical(spelling(profile.value)) !== canonical(spelling(before?.value))) {
        throw new Refusal('A time_zone edit by id can change only its note. Set a new item to change the zone.');
      }
      return { item: this.#context(this.store('context_item', { note: item.note }, old)) };
    }

    const target = item.kind === 'target' ? this.#target(item.body) : undefined;
    const supplement = item.kind === 'supplement' ? this.#supplement(item.body) : undefined;
    if (old && target && targetBody.parse(json(old.body)).metric !== target.metric) {
      throw new Refusal('A target cannot change its metric. Create a new target for a different metric.');
    }
    let payload: ContextBodyItem['body'] = target ?? supplement ?? item.body;
    if (item.kind === 'goal' && item.body.metrics) {
      payload = { ...item.body, metrics: item.body.metrics.map(metric => this.catalog.need(metric, 'metric').entry.key) };
    }
    let from = item.valid_from ?? old?.valid_from ?? this.standaloneTime({ at: 'now' }).day;
    const to = item.valid_to === undefined ? old?.valid_to ?? null : item.valid_to;
    if (isZone) {
      const zone = typeof profile.value === 'string' ? canonicalZone(profile.value) : undefined;
      if (!zone) throw new Refusal('time_zone requires an IANA zone');
      if (item.valid_to !== undefined) throw new Refusal('Replace time_zone without valid_to');
      const today = localDay(this.now, zone);
      if (item.valid_from !== undefined) {
        const requested = Date.parse(item.valid_from);
        const withinDay = [today, localDay(this.now, this.settings.zone)].some(date => Math.abs(Date.parse(date) - requested) <= 86_400_000);
        if (!withinDay) throw new Refusal('Use a time_zone valid_from within one day of today or omit it.');
      }
      payload = { key: profile.key, value: zone };
      from = item.valid_from ?? this.standaloneTime({ at: 'now', tz: zone }).day;
    }
    if (typeof from !== 'string' || (typeof to === 'string' && to < from)) {
      throw new Refusal('Set valid_from on or before valid_to');
    }

    const serialized = canonical(payload);
    checkContextSize('body', serialized);
    if (changeSnapshot(payload, false).truncated) {
      throw new Refusal('Each list in a context body must have at most 100 entries');
    }
    let closed: Row | undefined;
    const identity = supplement ? matchKey(supplement.name) : profile?.key ?? target?.metric;
    if (!old && to === null && identity !== undefined) {
      const open = supplement
        ? this.db.supplementItems(null, null).find(row => row.valid_to === null && matchKey(readSupplement(row).name) === identity)
        : this.db.openContext(profile ? 'profile' : 'target', identity)[0];
      if (open) {
        const start = textField(open, 'valid_from');
        if ((target || supplement) && from < start) {
          const message = `Choose a start date on or after the open ${item.kind} starts (context item ${numberField(open, 'id')})`;
          throw new Refusal(supplement
            ? `${message}. To correct an ended supplement, delete it and state it again with its start and end days.`
            : message);
        }
        closed = this.store('context_item', { valid_to: from < start ? start : from }, open);
      }
    }
    const note = item.note === undefined ? old?.note ?? null : item.note;
    const fields = { kind: item.kind, body: serialized, valid_from: from, valid_to: to, note };
    this.#checkContextOverlap(fields, item.id ?? null);
    const row = this.store('context_item', fields, old);
    if (isZone) this.#settings = undefined;
    return { item: this.#context(row), closed: closed && this.#context(closed) };
  }
}

function cursor(text: string | undefined) {
  if (text === undefined) return undefined;
  try {
    return pageCursor.parse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  } catch {
    throw new Refusal('Invalid records cursor');
  }
}

function compareNewest(a: { type: string; row: Row }, b: { type: string; row: Row }): number {
  const left = textField(a.row, '_order');
  const right = textField(b.row, '_order');
  if (left !== right) return left < right ? 1 : -1;
  if (a.type !== b.type) return a.type < b.type ? 1 : -1;
  return numberField(b.row, 'id') - numberField(a.row, 'id');
}

function changeSnapshot(value: unknown, nestedMarkers = true) {
  let truncated = false;
  function project(item: unknown): unknown {
    if (Array.isArray(item)) {
      if (item.length > 100) truncated = true;
      return item.slice(0, 100).map(project);
    }
    if (item !== null && typeof item === 'object') {
      const entries: Array<[string, unknown]> = Object.entries(item);
      const result = Object.fromEntries(entries.map(([key, child]) => [key, project(child)]));
      if (!nestedMarkers) return result;
      for (const [key, child] of entries) {
        const marker = `${key}_truncated`;
        if (Array.isArray(child) && child.length > 100 && Object.hasOwn(result, marker)) result[marker] = true;
      }
      return result;
    }
    return item;
  }
  return { value: project(value), truncated };
}

export class HealthHub {
  readonly #db: ServiceDatabase;
  readonly #clock: () => Date;

  constructor(db: ServiceDatabase, clock: () => Date = () => new Date()) {
    this.#db = db;
    this.#clock = clock;
  }

  #write<I extends WriteControls, T extends Record<string, unknown>>(
    tool: string, args: unknown, schema: z.ZodType<I>, run: (writer: Writer, input: I) => T,
  ): T | Record<string, unknown> {
    const controls = typeof args === 'object' && args !== null ? args : {};
    const key = 'request_key' in controls && typeof controls.request_key === 'string' ? controls.request_key : undefined;
    const preview = 'dry_run' in controls && controls.dry_run === true;
    return this.#db.atomic(() => {
      const existing = key === undefined ? undefined : this.#db.find('request_key', { key });
      if (existing && key !== undefined) {
        const parsed = existing.tool === tool ? schema.safeParse(args) : undefined;
        if (!parsed?.success || existing.request_sha256 !== normalizedRequestHash(parsed.data)) {
          throw new Refusal('The earlier call under this request key was committed with different contents. Use amend to correct the records it wrote.',
            { committed_tool: existing.tool, written_ids: this.#db.requestWrites(key) });
        }
        return replayReceipt(json(existing.response));
      }

      const input = schema.parse(args);
      rejectPrototypeKeys(args);
      const source = this.#db.find('source', { key: 'assistant' });
      if (!source) throw new Error('Installation has no assistant source');
      const writer = new Writer(this.#db, { id: numberField(source, 'id'), requestKey: key }, this.#clock());
      const result = run(writer, input);
      if (key !== undefined && !preview) this.#db.add('request_key', {
        key, tool, request_sha256: normalizedRequestHash(input), response: canonical(result), created_at: writer.at,
      });
      return result;
    }, preview);
  }

  record(args: unknown) {
    return this.#write('record', args, recordInput, (writer, input) => {
      const unresolved = new Map<string, ReturnType<Catalog['resolve']>>();
      const check = (name: string, vocab: 'metric' | 'event_kind') => {
        if (!writer.catalog.match(name, vocab)) unresolved.set(`${vocab}:${name}`, writer.catalog.resolve(name, vocab));
      };
      const submitted = (input.observations ?? []).map(observation => {
        if (!('event_id' in observation)) return { observation, parent: undefined };
        const { event_id, ...child } = observation;
        return { observation: child, parent: writer.observationParent(event_id) };
      });
      for (const { observation, parent } of submitted) {
        if (!writer.reentry('observation', observation, parent ? numberField(parent, 'id') : null)) check(observation.metric, 'metric');
      }
      for (const event of input.events ?? []) {
        if (writer.reentry('event', event)) continue;
        check(event.kind, 'event_kind');
        for (const observation of event.observations ?? []) check(observation.metric, 'metric');
      }
      if (unresolved.size > 0) throw new Refusal('Unresolved vocabulary names. Use matching keys or define the missing entries.',
        { unresolved: Array.from(unresolved.values()).slice(0, 100), truncated: unresolved.size > 100 });
      const observations = submitted.map(({ observation, parent }) => {
        const { row, input: entered } = writer.observation(observation, parent);
        return { ...writer.expose('observation', row, parent), ...reportedBounds(entered) };
      });
      const events = (input.events ?? []).map(item => writer.event(item));
      const warnings = events.flatMap(item => item.warning ? [item.warning] : []);
      return {
        observations,
        events: events.map(item => ({ ...writer.expose('event', item.event),
          observations: item.observations.slice(0, 199).map(child => ({
            ...writer.expose('observation', child.row, item.event), ...reportedBounds(child.input),
          })), observations_truncated: item.observations.length > 199 })),
        warnings: warnings.slice(0, 100),
        truncated: warnings.length > 100,
        dry_run: input.dry_run ?? false,
      };
    });
  }

  define(args: unknown) {
    return this.#write('define', args, defineInput, (writer, input) => ({
      entries: writer.catalog.define(input, writer.at, (vocab, id, before, after) =>
        writer.log(vocab, id, before === null ? 'insert' : 'update', before, after)),
      truncated: false,
      dry_run: input.dry_run ?? false,
    }));
  }

  amend(args: unknown) {
    return this.#write('amend', args, amendInput, (writer, input) => {
      if (input.changes.length === 0) throw new Refusal('An amendment needs at least one change');
      return { changes: input.changes.map(change => writer.amend(change)), truncated: false, dry_run: input.dry_run ?? false };
    });
  }

  setContext(args: unknown) {
    return this.#write('set_context', args, contextInput, (writer, input) => {
      const written = input.items.map(item => writer.setContext(item));
      const closed = written.flatMap(item => item.closed ? [item.closed] : []);
      return { items: written.map(item => item.item), closed: closed.slice(0, 100),
        truncated: closed.length > 100, dry_run: input.dry_run ?? false };
    });
  }

  findVocabulary(args: unknown) {
    const input = findVocabularyInput.parse(args);
    return this.#db.read(() => new Catalog(this.#db).find(input));
  }

  query(args: unknown) {
    rejectPrototypeKeys(args);
    const input = queryInput.parse(args);
    return this.#db.read(() => runQuery(this.#db, new Catalog(this.#db), dayStartHour(this.#db), input));
  }

  overview(args: unknown) {
    const input = overviewInput.parse(args);
    return this.#db.read(() => {
      const settings = timeSetting(this.#db);
      const day = input.as_of_day ?? inputTime(() => recordTime({ start: 'now' }, settings, this.#clock()).day);
      const omitZone = input.as_of_day === undefined;
      const zone = omitZone ? this.#db.history('context', { ids: [settings.zoneId], limit: 1 }) : [];
      const context = [...zone, ...this.#db.history('context', {
        fromDay: day, toDay: day, omitZone, limit: 101 - zone.length,
      })];
      const coverage = this.#db.coverage(31, 101);
      const imports = this.#db.lastImports(21);
      const nutrition = new Nutrition(this.#db, new Catalog(this.#db));
      return {
        day, day_start_hour: settings.dayStartHour, time_zone: settings.zone,
        context: context.slice(0, 100).map(exposeContext), context_truncated: context.length > 100,
        coverage: {
          entries: coverage.entries.slice(0, 30).map(({ sources, ...entry }) => {
            const keys = z.array(z.string()).parse(json(sources));
            return { ...entry, sources: keys.slice(0, 100), sources_truncated: keys.length > 100 };
          }),
          truncated: coverage.entries.length > 30,
          categories: coverage.categories, categories_truncated: false,
          more: 'find_vocabulary',
        },
        last_imports: imports.slice(0, 20).map(({ failed, ...run }) => ({ ...run,
          failed: run.finished_at === null ? null : failed === 1 })),
        last_imports_truncated: imports.length > 20,
        today: nutrition.dayProgress(day),
      };
    });
  }

  saveFood(args: unknown) {
    return this.#write('save_food', args, saveFoodInput, (writer, input) => {
      const ids = input.foods.flatMap(food => food.id === undefined ? [] : [food.id]);
      if (new Set(ids).size !== ids.length) throw new Refusal('Submit each food id only once per save');
      const rows = input.foods.map(food => writer.nutrition.save(writer, food));
      writer.nutrition.validateFoods(rows.map(row => numberField(row, 'id')));
      return { foods: rows.map(row => writer.nutrition.showFood(writer.nutrition.food(numberField(row, 'id')))),
        truncated: false, dry_run: input.dry_run ?? false };
    });
  }

  logIntake(args: unknown) {
    return this.#write('log_intake', args, logIntakeInput, (writer, input) => writer.nutrition.logMeals(writer, input));
  }

  findFoods(args: unknown) {
    const input = findFoodsInput.parse(args);
    return this.#db.read(() => {
      const now = this.#clock();
      const today = input.mode === 'usual' ? recordTime({ start: 'now' }, timeSetting(this.#db), now).day : undefined;
      return new Nutrition(this.#db, new Catalog(this.#db)).find(input, today);
    });
  }

  getRecords(args: unknown, dayNutrientLimit?: number) {
    const input = getRecordsInput.parse(args);
    return this.#db.read(() => this.#readRecords(input, dayNutrientLimit));
  }

  #readRecords(input: ReturnType<typeof getRecordsInput.parse>, dayNutrientLimit?: number) {
    const catalog = new Catalog(this.#db);
    const zone = input.types.includes('change') && (input.from_day || input.to_day)
      ? timeSetting(this.#db).zone : undefined;
    const limit = input.limit ?? 100;
    const eventKinds: number[] = [];
    const contextKinds: string[] = [];
    const contextRequested = input.types.includes('context');
    const eventRequested = input.types.includes('event') || input.types.includes('observation');
    const intakeRequested = input.types.includes('intake');
    for (const kind of input.kinds ?? []) {
      const context = contextRequested && contextKind.safeParse(kind).success;
      const entry = catalog.match(kind, 'event_kind')?.entry;
      const event = entry && (eventRequested || (intakeRequested && entry.key === 'meal'));
      if (!context && !event) throw new Refusal(`Kind ${kind} is unknown or inapplicable to the requested record types`);
      if (context) contextKinds.push(kind);
      if (event) eventKinds.push(entry.id);
    }
    const filter = {
      deleted: input.include_deleted, fromDay: input.from_day, toDay: input.to_day,
      since: zone && input.from_day ? localMidnight(input.from_day, zone) : undefined,
      until: zone && input.to_day ? localMidnight(input.to_day, zone, true) : undefined,
      ids: input.ids, cursor: cursor(input.cursor), limit: limit + 1,
      kinds: input.kinds === undefined ? undefined : eventKinds,
      contextKinds: input.kinds?.length ? contextKinds : undefined,
      metrics: input.metrics?.map(name => catalog.need(name, 'metric').entry.id),
    };
    const rows = Array.from(new Set(input.types)).flatMap(type => this.#db.history(type, filter).map(row => ({ type, row })));
    const page = rows.sort(compareNewest).slice(0, limit);
    const truncated = rows.length > limit;
    const last = page.at(-1);
    const nutrition = new Nutrition(this.#db, catalog);
    const days = Array.from(new Set(page.filter(({ type }) => type === 'intake')
      .map(({ row }) => textField(row, 'meal_day'))));
    return {
      records: page.map(({ type, row }) => this.#record(type, row, catalog, nutrition)),
      next_cursor: truncated && last ? Buffer.from(canonical({
        order: last.row._order, id: last.row.id, type: last.type,
      })).toString('base64url') : null,
      truncated,
      ...(input.types.includes('intake') ? { days: days.slice(0, 100).map(day => nutrition.day(day, dayNutrientLimit)),
        days_truncated: days.length > 100 } : {}),
    };
  }

  #record(type: RecordType, row: Row, catalog: Catalog, nutrition: Nutrition) {
    if (type === 'observation') return { type, ...exposeObservation(row, catalog, true) };
    if (type === 'context') return { type, ...exposeContext(row) };
    if (type === 'event') return { type, ...decodedRows(row) };
    if (type === 'food') return { type, ...nutrition.showFood(row) };
    if (type === 'intake') return { type, ...nutrition.showIntake(row) };
    const { _order, tbl, before, after, updated_by_source, ...fields } = row;
    const previous = changeSnapshot(withoutHash(json(before)), tbl !== 'context_item');
    const next = changeSnapshot(withoutHash(json(after)), tbl !== 'context_item');
    return { type, ...fields, table: tbl, before: previous.value, after: next.value,
      before_truncated: previous.truncated, after_truncated: next.truncated };
  }
}
