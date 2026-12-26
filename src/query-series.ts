import type { Catalog } from './catalog.ts';
import { numberField, textField, type Row, type ServiceDatabase } from './db.ts';
import { canonical, queryAttributes, Refusal, type EventFilter, type QueryInput } from './input.ts';
import { addPart, addStanding, combineNutrients, nutrientAmount, readSupplement, type Nutrients } from './nutrients.ts';
import { compensatedSum } from './sum.ts';
import { boundRoundoff, conversion, exceedsBound } from './units.ts';

type Entry = ReturnType<Catalog['get']>;
type SeriesInput = QueryInput['series'][number];
type Reducer = NonNullable<Extract<SeriesInput, { metric: string }>['reducer']>;
type EventWhere = Omit<EventFilter, 'attributes'> & {
  attributes: Readonly<Record<string, string | number | boolean>>;
};
type ClockWindow = { after?: number; before?: number };
type EventSeries = { event: Entry; where: EventWhere; window: ClockWindow };
export type Series =
  | { metric: Entry; reducer: Reducer; supplements: boolean }
  | (EventSeries & { measure: 'count' | 'duration_min' | 'start_local' | 'end_local' })
  | (EventSeries & { attribute: string; reducer: Reducer });

export type DayRange = { first: number; last: number };
export type DayValue = {
  value: number | null;
  basis: Map<string, number>;
  sources: Set<string>;
  qualified: number;
  roundoff?: number;
  complete?: boolean;
  multipleFoodSources?: boolean;
  supplements?: number;
  eventsWithoutDuration?: number;
};
type TimedValue = { value: number; time: number; id: number };
type Reading = TimedValue & { basis: string; source: string; qualified: boolean; roundoff: number };

const dayMs = 86_400_000;
const minuteMs = 60_000;
const rowLimit = 1_000_000;

export function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / dayMs;
}

export function dayText(day: number): string {
  return new Date(day * dayMs).toISOString().slice(0, 10);
}

export function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Refusal('A query aggregate is outside the supported numeric range');
  return value;
}

export function sum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  return finite(total);
}

export function mean(values: number[], total = values.reduce((result, value) => result + value, 0)): number {
  return Number.isFinite(total) ? total / values.length : sum(values.map(value => value / values.length));
}

export function isNutrient(series: Series): boolean {
  return 'metric' in series && series.metric.row.category === 'nutrient';
}

export function isClock(series: Series): boolean {
  return 'measure' in series && (series.measure === 'start_local' || series.measure === 'end_local');
}

export function isDuration(series: Series): boolean {
  return 'measure' in series && series.measure === 'duration_min';
}

export function numericMetric(catalog: Catalog, name: string) {
  const match = catalog.need(name, 'metric');
  if (match.entry.row.value_type !== 'number') {
    throw new Refusal(`Text metric ${match.entry.key} cannot be aggregated. Use get_records to read it.`);
  }
  return match;
}

export function resolveSeries(catalog: Catalog, input: SeriesInput, dayStart: number): Series {
  if ('metric' in input) {
    const { entry } = numericMetric(catalog, input.metric);
    const reducer = input.reducer ?? entry.row.daily_reducer;
    if (reducer !== 'sum' && reducer !== 'mean' && reducer !== 'last' && reducer !== 'min' && reducer !== 'max') {
      throw new Error(`Metric ${entry.key} has an invalid daily reducer`);
    }
    const display = entry.row.display_unit;
    if (reducer === 'sum' && typeof display === 'string' &&
        conversion(display, textField(entry.row, 'unit'), entry.conversions).offset !== 0) {
      throw new Refusal(`Metric ${entry.key} cannot use sum with an offset display conversion`);
    }
    return { metric: entry, reducer, supplements: input.supplements ?? true };
  }
  const { entry: event } = catalog.need(input.event_kind, 'event_kind');
  const where = { ...input.where, attributes: queryAttributes.parse(input.where?.attributes ?? {}) };
  const window = clockWindow(where, dayStart);
  return 'attribute' in input ? { event, where, window, attribute: input.attribute, reducer: input.reducer }
    : { event, where, window, measure: input.measure };
}

function accumulate<K>(amounts: Map<K, number>, key: K, value: number): void {
  amounts.set(key, finite((amounts.get(key) ?? 0) + value));
}

function reduce(values: TimedValue[], reducer: Reducer): number {
  if (reducer === 'last') return latest(values).value;
  if (reducer === 'mean' || reducer === 'sum') {
    const numbers = values.map(row => row.value);
    const total = compensatedSum(numbers);
    return reducer === 'mean' ? mean(numbers, total) : finite(total);
  }
  let result = values[0]!.value;
  for (const row of values) result = reducer === 'min' ? Math.min(result, row.value) : Math.max(result, row.value);
  return result;
}

function latest<T extends TimedValue>(rows: T[]): T {
  return rows.reduce((last, row) =>
    row.time > last.time || (row.time === last.time && row.id > last.id) ? row : last);
}

function describeReads(values: Reading[], reducer: Reducer): DayValue {
  const basis = new Map<string, number>();
  const sources = new Set<string>();
  for (const row of values) {
    accumulate(basis, row.basis, 1);
    sources.add(row.source);
  }
  if (values.length === 0) return { value: null, basis, sources, qualified: 0 };
  const selected = reducer === 'last' ? latest(values) : undefined;
  const value = selected?.value ?? reduce(values, reducer);
  const used = selected ? [selected] : reducer === 'min' || reducer === 'max'
    ? values.filter(row => row.value === value) : values;
  const qualified = used.filter(row => row.qualified).length;
  const roundoff = used.reduce((bound, row) => reducer === 'sum' ? bound + row.roundoff : Math.max(bound, row.roundoff), 0);
  return { value, basis, sources, qualified, roundoff };
}

function localMinutes(instant: number, offset: number, day: number, dayStart: number): number {
  return clockMinute((instant - day * dayMs) / minuteMs + offset - dayStart);
}

function clockMinute(value: number): number {
  return ((value % 1440) + 1440) % 1440;
}

function clockWindow(where: EventWhere, dayStart: number): ClockWindow {
  const minute = (value: string) => clockMinute(Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) - dayStart);
  const after = where.start_local_after === undefined ? undefined : minute(where.start_local_after);
  const before = where.start_local_before === undefined ? undefined : minute(where.start_local_before);
  if (before !== undefined && (after === before || (after === undefined && before === 0))) {
    throw new Refusal('Empty clock window. Choose distinct bounds that include some time.');
  }
  return { after, before };
}

function inClockWindow(start: number | null, { after, before }: ClockWindow): boolean {
  if (after === undefined && before === undefined) return true;
  if (start === null) return false;
  if (after !== undefined && before !== undefined && after > before) return start >= after || start < before;
  return (after === undefined || start >= after) && (before === undefined || start < before);
}

export function printClock(value: number, dayStart: number): string {
  const clock = clockMinute(Math.min(Math.round(value), 1439) + dayStart);
  return `${String(Math.floor(clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}`;
}

function eventReading(row: Row, series: Exclude<Series, { metric: Entry }>, day: number, dayStart: number) {
  const time = Date.parse(textField(row, 'start_utc'));
  const end = typeof row.end_utc === 'string' ? Date.parse(row.end_utc) : null;
  const minimum = series.where.min_duration_min;
  const attributes: unknown = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : null;
  const fields = (typeof attributes === 'object' && attributes !== null && !Array.isArray(attributes) ? attributes : {}) as
    Record<string, unknown>;
  for (const [key, value] of Object.entries(series.where.attributes)) {
    if (!Object.hasOwn(fields, key) || fields[key] !== value) return;
  }
  const timed = row.time_precision !== 'day';
  const start = timed ? localMinutes(time, numberField(row, 'start_offset_min'), day, dayStart) : null;
  if (!inClockWindow(start, series.window)) return;
  const duration = timed && end !== null ? (end - time) / minuteMs : null;
  if (minimum !== undefined && (duration === null ? !isDuration(series) : exceedsBound(minimum, duration))) return;

  if ('attribute' in series) {
    const value = Object.hasOwn(fields, series.attribute) ? fields[series.attribute] : null;
    if (value === null) return;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Refusal(`Event attribute ${series.attribute} on ${series.event.key} is not numeric`);
    }
    return value;
  }
  switch (series.measure) {
    case 'count': return 1;
    case 'duration_min': return duration;
    case 'start_local': return start;
    case 'end_local': return end === null ? null : localMinutes(end, numberField(row, 'end_offset_min'), day, dayStart);
  }
}

type Intake = { vector: Nutrients; day: number; id: number; time: number; source: string };

export class DaySeriesReader {
  readonly #db: ServiceDatabase;
  readonly #dayStart: number;
  readonly #cache = new Map<string, Map<number, DayValue>>();
  #rowsRead = 0;
  #usedSupplements = false;

  constructor(db: ServiceDatabase, dayStart: number) {
    this.#db = db;
    this.#dayStart = dayStart;
  }

  get usedSupplements() {
    return this.#usedSupplements;
  }

  *#bounded(rows: Iterable<Row>) {
    for (const row of rows) {
      if (++this.#rowsRead > rowLimit) throw new Refusal('Query exceeds its record budget. Use a shorter date range or fewer series and conditions.');
      yield row;
    }
  }

  read(series: Series, range: DayRange): Map<number, DayValue> {
    if (range.last < range.first) return new Map();
    const key = canonical([range, 'metric' in series ? ['metric', series.metric.id, series.reducer, series.supplements]
      : ['event', series.event.id, 'measure' in series ? series.measure : [series.attribute, series.reducer], series.where]]);
    const existing = this.#cache.get(key);
    if (existing) return existing;
    const from = dayText(range.first);
    const through = dayText(range.last);
    const result = 'metric' in series && isNutrient(series)
      ? this.#nutrients(series, from, through) : this.#readings(series, from, through);
    this.#cache.set(key, result);
    return result;
  }

  #readings(series: Series, from: string, through: string) {
    const metric = 'metric' in series ? series.metric : undefined;
    const duration = isDuration(series);
    const isEnd = 'measure' in series && series.measure === 'end_local';
    const rows = 'metric' in series ? this.#db.queryObservations(series.metric.id, from, through)
      : this.#db.queryEvents(series.event.id, from, through);
    const daily = new Map<number, { readings: Reading[]; omitted: number }>();
    const roundoffByUnit = new Map<string, number>();
    function observationRoundoff(unit: unknown): number {
      if (!metric || typeof unit !== 'string') return 0;
      const known = roundoffByUnit.get(unit);
      if (known !== undefined) return known;
      // The converted result can be near zero even when its two affine terms were large.
      const roundoff = boundRoundoff(conversion(unit, textField(metric.row, 'unit'), metric.conversions).offset);
      roundoffByUnit.set(unit, roundoff);
      return roundoff;
    }
    for (const row of this.#bounded(rows)) {
      const day = dayNumber(textField(row, 'day'));
      const value = 'metric' in series ? numberField(row, 'value_num') : eventReading(row, series, day, this.#dayStart);
      if (value === undefined || (value === null && !duration)) continue;
      const group = daily.get(day) ?? { readings: [], omitted: 0 };
      if (value === null) group.omitted++;
      else group.readings.push({ value: finite(value), source: textField(row, 'source'), basis: textField(row, 'basis'),
        time: Date.parse(textField(row, isEnd ? 'end_utc' : 'start_utc')), id: numberField(row, 'id'),
        qualified: typeof row.qualifier === 'string', roundoff: observationRoundoff(row.reported_unit) });
      daily.set(day, group);
    }
    const reducer = 'reducer' in series ? series.reducer : series.measure === 'start_local' ? 'min'
      : isEnd ? 'last' : 'sum';
    return new Map(Array.from(daily, ([day, group]) => [day, { ...describeReads(group.readings, reducer),
      ...(duration ? { eventsWithoutDuration: group.omitted } : {}) }]));
  }

  #nutrients(series: Extract<Series, { metric: Entry }>, from: string, through: string) {
    const metric = series.metric.id;
    const intakes = new Map<number, Intake>();
    for (const row of this.#bounded(this.#db.queryIntakeParts(metric, from, through))) {
      const id = numberField(row, 'id');
      let intake = intakes.get(id);
      if (!intake) {
        intake = { id, day: dayNumber(textField(row, 'day')), time: Date.parse(textField(row, 'start_utc')),
          source: textField(row, 'source'), vector: new Map() };
        intakes.set(id, intake);
      }
      if (row.amount === null) continue;
      addPart(intake.vector, metric, textField(row, 'basis'), numberField(row, 'amount'));
      const part = intake.vector.get(metric);
      if (part && row.gap === 1) part.incomplete = true;
    }

    const supplements = series.reducer === 'sum' && series.supplements && intakes.size > 0
      ? Array.from(this.#bounded(this.#db.supplementItems(from, through))).flatMap(row => {
        const { nutrients } = readSupplement(row);
        const key = series.metric.key;
        return !nutrients || !Object.hasOwn(nutrients, key) ? [] : [{
          nutrient: nutrients[key]!, from: textField(row, 'valid_from'),
          to: row.valid_to === null ? null : textField(row, 'valid_to'), source: textField(row, 'source'),
        }];
      }) : [];
    const days = new Map<number, DayValue>();
    for (const [day, rows] of Map.groupBy(intakes.values(), row => row.day)) {
      const food = combineNutrients(rows.map(row => row.vector));
      const standing: Nutrients = new Map();
      const sources = new Set<string>();
      const readings = rows.flatMap(row => {
        const part = row.vector.get(metric);
        if (!part) return [];
        sources.add(row.source);
        return [{ id: row.id, time: row.time, value: nutrientAmount(part) }];
      });
      const multipleFoodSources = sources.size > 1;
      if (supplements.length > 0) {
        const date = dayText(day);
        for (const { nutrient, from, to, source } of supplements) {
          if (from <= date && (to === null || to > date)) {
            addPart(standing, metric, nutrient.basis, nutrient.value);
            sources.add(source);
          }
        }
      }
      const combined = addStanding(food, standing).get(metric);
      if (!combined) continue;
      const supplementPart = standing.get(metric);
      const amount = supplementPart ? nutrientAmount(supplementPart) : undefined;
      this.#usedSupplements ||= amount !== undefined;
      const value = series.reducer === 'sum' ? nutrientAmount(combined) : reduce(readings, series.reducer);
      days.set(day, { value, basis: combined.byBasis, sources, qualified: 0, complete: !combined.incomplete, multipleFoodSources,
        ...(amount === undefined ? {} : { supplements: amount }) });
    }
    return days;
  }
}
