import type { Catalog } from './catalog.ts';
import { textField, type ServiceDatabase } from './db.ts';
import { Refusal, type QueryInput } from './input.ts';
import {
  dayNumber, dayText, DaySeriesReader, finite, isClock, isDuration, isNutrient, mean, numericMetric, printClock, resolveSeries, sum,
  type DayRange, type DayValue, type Series,
} from './query-series.ts';
import { boundRoundoff, conversion, exceedsBound, toCanonical } from './units.ts';

type Bucket = NonNullable<QueryInput['bucket']>;
type PeriodName = 'current' | 'comparison';
type DayWindow = DayRange & { anchor: number };
type DayEntry = [number, DayValue];
type MeasuredValue = DayValue & { value: number };
type MeasuredDay = [number, MeasuredValue];
type Pair = { a: MeasuredValue; b: MeasuredValue };
type Op = '<' | '<=' | '>' | '>=';
type Cutoff = { metric: string; op: Op; value: number; unit: string; inclusive: boolean };
type SplitInput = NonNullable<QueryInput['split']>[number];

const listLimit = 100;
export const queryCellLimit = 400;
export const queryOutputBytes = 4 * 1024 * 1024;
const firstDay = dayNumber('0001-01-01');

function anchor(day: number, bucket: Bucket): number {
  if (bucket === 'all') return 0;
  if (bucket === 'day') return day;
  if (bucket === 'week') return day - (((day + 3) % 7 + 7) % 7);
  const date = dayText(day);
  return dayNumber(`${date.slice(0, 7)}-01`);
}

function windowEnd(from: number, key: number, last: number, bucket: Bucket): number {
  if (bucket === 'all') return last;
  if (bucket === 'day') return from;
  if (bucket === 'week') return Math.min(last, key + 6);
  const date = new Date(`${dayText(key)}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return Math.min(last, date.getTime() / 86_400_000 - 1);
}

function periods(input: QueryInput, bucket: Bucket, groupCount: number) {
  const sizes = input.series.length + Number(input.correlate !== undefined);
  const inputs: { name: PeriodName; from_day: string; to_day: string }[] = [
    { name: 'current', from_day: input.from_day, to_day: input.to_day },
  ];
  if (input.compare_to) inputs.push({ name: 'comparison', ...input.compare_to });
  let cells = 0;
  return inputs.map(({ name, from_day, to_day }) => {
    const range = { first: dayNumber(from_day), last: dayNumber(to_day) };
    if (bucket === 'day' && range.last - range.first + 1 > 120) {
      throw new Refusal('Daily queries are limited to 120 days per period. Use a coarser bucket such as week or month.');
    }
    const windows: DayWindow[] = [];
    for (let from = range.first; from <= range.last;) {
      cells += groupCount * sizes;
      if (cells > queryCellLimit) {
        throw new Refusal('Query would exceed 400 cells. Use a coarser bucket, fewer series or fewer splits.');
      }
      const key = anchor(from, bucket);
      const last = windowEnd(from, key, range.last, bucket);
      windows.push({ anchor: key, first: from, last });
      from = last + 1;
    }
    return { name, from_day, to_day, range, windows };
  });
}

function operator(op: Op): string {
  if (op === '>=') return '≥';
  if (op === '<=') return '≤';
  return op;
}

function appliedFilter(where: Extract<Series, { event: unknown }>['where']) {
  return { ...where,
    ...(where.start_local_after === undefined ? {} : { start_local_after_inclusive: true }),
    ...(where.start_local_before === undefined ? {} : { start_local_before_inclusive: false }),
    ...(where.min_duration_min === undefined ? {} : { min_duration_inclusive: true }),
  };
}

function splitPlan(catalog: Catalog, input: SplitInput, dayStart: number) {
  const when = input.when.map(condition => {
    if ('metric' in condition) {
      const series = resolveSeries(catalog, { metric: condition.metric }, dayStart);
      const { entry, factor } = numericMetric(catalog, condition.metric);
      const unit = textField(entry.row, 'unit');
      const value = toCanonical(condition.value, condition.unit, unit, entry.conversions,
        { factor, summed: entry.row.daily_reducer === 'sum' });
      const rule = conversion(condition.unit ?? unit, unit, entry.conversions);
      const roundoff = boundRoundoff(rule.offset) * (factor ?? 1);
      const cutoff: Cutoff = { metric: entry.key, op: condition.op, value, unit,
        inclusive: condition.op === '<=' || condition.op === '>=' };
      return { series, cutoff, roundoff, label: `${entry.key} ${operator(condition.op)} ${value} ${unit}` };
    }
    const series = resolveSeries(catalog, { ...condition, measure: 'count' }, dayStart);
    if (!('event' in series)) throw new Error('Expected an event condition');
    const where = series.where;
    const parts = [`${series.event.key} recorded`];
    if (where.start_local_after !== undefined) parts.push(`start ≥ ${where.start_local_after}`);
    if (where.start_local_before !== undefined) parts.push(`start < ${where.start_local_before}`);
    if (where.min_duration_min !== undefined) parts.push(`duration ≥ ${where.min_duration_min} min`);
    for (const [key, value] of Object.entries(where.attributes)) parts.push(`${key} = ${JSON.stringify(value)}`);
    return { series, cutoff: { event_kind: series.event.key, where: appliedFilter(where) }, roundoff: 0, label: parts.join(', ') };
  });
  const offset = input.offset_days ?? 0;
  const suffix = offset === 0 ? '' : ` (${offset} ${offset === 1 ? 'day' : 'days'} earlier)`;
  return { offset, when, name: when.map(condition => condition.label).join(' and ') + suffix };
}

function matches(value: number, cutoff: Cutoff, roundoff: number): boolean {
  const below = exceedsBound(cutoff.value, value, roundoff);
  const above = exceedsBound(value, cutoff.value, roundoff);
  switch (cutoff.op) {
    case '<': return below;
    case '>': return above;
    case '<=': return !above;
    case '>=': return !below;
  }
}

function splitDays(reader: DaySeriesReader, range: DayRange, splits: ReturnType<typeof splitPlan>[]) {
  const assigned = new Map<number, number>();
  const accepted = splits.map(split => split.when.map(condition => {
    const from = Math.max(firstDay, range.first - split.offset);
    const dates = new Set<number>();
    for (const [day, point] of reader.read(condition.series, { first: from, last: range.last - split.offset })) {
      if (point.value === null) continue;
      const outcomeDay = day + split.offset;
      if ('metric' in condition.cutoff) {
        if (point.qualified > 0) assigned.set(outcomeDay, -1);
        else if (matches(point.value, condition.cutoff, (point.roundoff ?? 0) + condition.roundoff)) dates.add(outcomeDay);
      } else {
        dates.add(outcomeDay);
      }
    }
    return dates;
  }));
  const qualifiedExcluded = assigned.size;
  for (const [group, conditions] of accepted.entries()) {
    const candidates = conditions.reduce((smallest, days) => days.size < smallest.size ? days : smallest);
    for (const day of candidates) {
      if (!assigned.has(day) && conditions.every(days => days.has(day))) assigned.set(day, group);
    }
  }
  return { assigned, qualifiedExcluded };
}

function statistics(values: number[]) {
  if (values.length === 0) return { mean: null, median: null, min: null, max: null, sd: null };
  const sorted = values.sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  const middle = sorted[mid]!;
  const average = mean(sorted);
  const scale = Math.max(Math.abs(min), Math.abs(max));
  const sd = scale === 0 ? 0 : Math.sqrt(mean(sorted.map(value => (value / scale - average / scale) ** 2))) * scale;
  return { mean: average, median: sorted.length % 2 ? middle : mean([sorted[mid - 1]!, middle]), min, max, sd: finite(sd) };
}

function aggregate(series: Series, points: MeasuredDay[], dayStart: number) {
  const stats = statistics(points.map(([, point]) => point.value));
  const nutrient = isNutrient(series);
  const basis = new Map<string, number>();
  const singleBasis = new Map<string, number>();
  const seenSources = new Set<string>();
  let multiSourceDays = 0;
  let supplements: number | undefined;
  for (const [, point] of points) {
    if ('metric' in series && (nutrient ? point.multipleFoodSources : point.sources.size > 1)) multiSourceDays++;
    for (const source of point.sources) seenSources.add(source);
    if (point.supplements !== undefined) supplements = finite((supplements ?? 0) + point.supplements);
    for (const [key, amount] of point.basis) {
      basis.set(key, finite((basis.get(key) ?? 0) + amount));
      if (point.basis.size === 1) singleBasis.set(key, (singleBasis.get(key) ?? 0) + 1);
    }
  }
  const sources = Array.from(seenSources).sort();
  const basisTotal = sum(basis.values());
  const common = {
    n_days: points.length,
    basis_mix: Object.fromEntries(Array.from(basis, ([key, weight]) => [key, basisTotal === 0 ? null : weight / basisTotal])),
    sources: sources.slice(0, listLimit), sources_truncated: sources.length > listLimit,
    qualified_n: sum(points.map(([, point]) => point.qualified)),
    ...(multiSourceDays ? { warning: { code: 'multiple_sources_on_same_day' as const, days: multiSourceDays } } : {}),
  };

  if (!('metric' in series)) {
    if (isClock(series)) {
      const clock = (value: number | null) => value === null ? null : printClock(value, dayStart);
      return { ...common, unit: 'HH:MM', sd_unit: 'min', mean: clock(stats.mean), median: clock(stats.median),
        min: clock(stats.min), max: clock(stats.max), sd: stats.sd };
    }
    const unit = 'attribute' in series ? '1' : series.measure === 'count' ? 'count' : 'min';
    return { ...common, unit, ...stats };
  }

  const canonicalUnit = textField(series.metric.row, 'unit');
  const displayUnit = typeof series.metric.row.display_unit === 'string' ? series.metric.row.display_unit : canonicalUnit;
  const rule = conversion(displayUnit, canonicalUnit, series.metric.conversions);
  const convert = (value: number | null) => value === null ? null : (value - rule.offset) / rule.factor;
  const display = {
    mean: convert(stats.mean), median: convert(stats.median), min: convert(stats.min), max: convert(stats.max),
    sd: stats.sd === null ? null : stats.sd / rule.factor,
  };
  const displayedBasis = nutrient ? Array.from(basis, ([key, amount]) =>
    [key, (amount - (singleBasis.get(key) ?? 0) * rule.offset) / rule.factor] as const) : [];
  const displayedSupplements = supplements === undefined ? undefined : supplements / rule.factor;
  const useDisplay = Object.values(display).every(value => value === null || Number.isFinite(value)) &&
    displayedBasis.every(([, amount]) => Number.isFinite(amount)) &&
    (displayedSupplements === undefined || Number.isFinite(displayedSupplements));
  return {
    ...common, unit: useDisplay ? displayUnit : canonicalUnit, ...(useDisplay ? display : stats),
    ...(nutrient ? { by_basis: Object.fromEntries(useDisplay ? displayedBasis : basis),
      complete_days: points.filter(([, point]) => point.complete).length } : {}),
    ...(supplements === undefined ? {} : { supplements: useDisplay ? displayedSupplements : supplements }),
  };
}

function measured(point: DayValue): point is MeasuredValue {
  return point.value !== null;
}

function ranks(values: MeasuredValue[]) {
  const ordered = values.map((point, index) => ({ point, index })).sort((a, b) => a.point.value - b.point.value);
  const ranked: number[] = [];
  for (let first = 0; first < ordered.length;) {
    const anchor = ordered[first]!.point;
    let end = first + 1;
    while (end < ordered.length) {
      const point = ordered[end]!.point;
      if (exceedsBound(point.value, anchor.value, (point.roundoff ?? 0) + (anchor.roundoff ?? 0))) break;
      end++;
    }
    const rank = (first + 1 + end) / 2;
    for (let index = first; index < end; index++) ranked[ordered[index]!.index] = rank;
    first = end;
  }
  return ranked;
}

function spearman(pairs: Pair[]) {
  const n = pairs.length;
  if (n < 2) return { rho: null, n };
  const a = ranks(pairs.map(pair => pair.a));
  const b = ranks(pairs.map(pair => pair.b));
  const center = (n + 1) / 2;
  const squaredSpread = (ranks: number[]) => sum(ranks.map(rank => (rank - center) ** 2));
  const divisor = Math.sqrt(squaredSpread(a) * squaredSpread(b));
  const dot = sum(a.map((rank, index) => (rank - center) * (b[index]! - center)));
  return { rho: divisor === 0 ? null : Math.max(-1, Math.min(1, dot / divisor)), n };
}

function missingDays(
  window: DayWindow, group: number, dates: number[] | undefined, groupSize: number, assigned: Map<number, number>, points: DayEntry[],
) {
  const count = groupSize - points.length;
  const items: string[] = [];
  const limit = Math.min(count, listLimit);
  const present = new Set(points.map(([day]) => day));
  if (dates) {
    for (const day of dates) {
      if (items.length >= limit) break;
      if (!present.has(day)) items.push(dayText(day));
    }
  } else {
    // Stop as soon as the capped missing-day list is full, even for very long sparse ranges.
    for (let day = window.first; day <= window.last && items.length < limit; day++) {
      if ((assigned.get(day) ?? group) === group && !present.has(day)) items.push(dayText(day));
    }
  }
  return { count, items, truncated: count > items.length };
}

export function runQuery(db: ServiceDatabase, catalog: Catalog, dayStartHour: number, input: QueryInput) {
  const bucket = input.bucket ?? 'all';
  const splits = input.split ?? [];
  const rest = splits.length;
  const ranges = periods(input, bucket, rest + 1);
  const dayStart = dayStartHour * 60;
  const names = new Set([rest ? 'no qualifying record' : 'all days']);
  const planned = splits.map((split, index) => {
    const plan = splitPlan(catalog, split, dayStart);
    while (names.has(plan.name)) plan.name += ` (split ${index + 1})`;
    names.add(plan.name);
    return plan;
  });
  const series = input.series.map(spec => resolveSeries(catalog, spec, dayStart));
  const reader = new DaySeriesReader(db, dayStart);
  const cells = [];
  const outcomes = [];
  const correlations = [];
  const periodsInfo = [];
  const correlate = input.correlate;

  for (const period of ranges) {
    const { assigned, qualifiedExcluded } = splitDays(reader, period.range, planned);
    periodsInfo.push({ period: period.name, from_day: period.from_day, to_day: period.to_day,
      qualified_excluded_days: qualifiedExcluded });
    const groupFor = (day: number) => assigned.get(day) ?? rest;
    const byBucket = Map.groupBy(assigned, ([day]) => anchor(day, bucket));
    const values = series.map(spec => reader.read(spec, period.range));
    const samples = values.map(points => Map.groupBy(points, ([day]) => anchor(day, bucket)));

    for (const window of period.windows) {
      const days = byBucket.get(window.anchor) ?? [];
      const explicitDays = Map.groupBy(days.sort(([a], [b]) => a - b).map(([day]) => day), groupFor);
      const selected = samples.map(byWindow => Map.groupBy(byWindow.get(window.anchor) ?? [], ([day]) => groupFor(day)));
      const bucketName = bucket === 'all' ? bucket : dayText(window.anchor);

      for (let group = 0; group <= rest; group++) {
        const dates = group === rest ? undefined : explicitDays.get(group) ?? [];
        const groupSize = dates?.length ?? window.last - window.first + 1 - days.length;
        const key = { period: period.name, bucket: bucketName, group };
        for (const [index, spec] of series.entries()) {
          const points = selected[index]!.get(group) ?? [];
          const known = points.filter((entry): entry is MeasuredDay => measured(entry[1]));
          const cell = aggregate(spec, known, dayStart);
          cells.push({ ...key, series: index, ...cell,
            ...(isDuration(spec) ? {
              events_without_duration: sum(points.map(([, point]) => point.eventsWithoutDuration ?? 0)),
            } : {}) });
          outcomes.push({ ...key, series: index, n_days: cell.n_days,
            missing_days: missingDays(window, group, dates, groupSize, assigned, known) });
        }
        if (correlate) {
          const lag = correlate.lag_days ?? 0;
          const pairs = (selected[correlate.a]!.get(group) ?? []).flatMap(([day, a]) => {
            const shifted = day + lag;
            const b = values[correlate.b]!.get(shifted);
            return measured(a) && b && measured(b) && groupFor(shifted) !== -1 ? [{ a, b }] : [];
          });
          correlations.push({ ...key, ...spearman(pairs) });
        }
      }
    }
  }

  const hour = String(dayStartHour).padStart(2, '0');
  const explainsSupplements = reader.usedSupplements ||
    series.some(spec => 'metric' in spec && isNutrient(spec) && (spec.reducer !== 'sum' || !spec.supplements));
  const result = {
    series: series.map(spec => 'metric' in spec ? { metric: spec.metric.key, reducer: spec.reducer,
      ...(spec.supplements ? {} : { supplements: false as const }) }
      : 'attribute' in spec ? { event_kind: spec.event.key, attribute: spec.attribute, reducer: spec.reducer }
      : { event_kind: spec.event.key, measure: spec.measure }),
    cells,
    ...(correlate ? { correlations, correlations_truncated: false } : {}),
    truncated: cells.some(cell => cell.sources_truncated) || outcomes.some(value => value.missing_days.truncated),
    conventions: {
      day: `logical day = local date at start; days begin ${hour}:00; an event belongs to the day it started`,
      clock: 'Start and end times follow the logical-day clock, which wraps at the day start. Each endpoint uses its own stored offset. Nominal starts are omitted.',
      nutrient_completeness: 'Complete means the nutrient is known for the logged food. The records do not establish whether everything eaten was logged.' +
        (explainsSupplements ? ' Only daily sum includes supplements, on days with logged food. Set supplements to false for food alone. The supplements field totals that contribution over the bucket. Nutrient split conditions use the metric\'s daily reducer.' : ''),
      event_reduction: 'Each day uses the count of matching events, their total duration, the earliest start on the logical-day clock, or the latest end by time. Duration totals omit events without a measurable interval and report their count in events_without_duration.',
      attribute_filters: 'Attribute filters match names and values exactly, including letter case.',
      bucket, range_inclusive: true, first_match_wins: true,
      periods: periodsInfo, periods_truncated: false,
      series_filters: series.flatMap((spec, index) => 'event' in spec ? [{ series: index, where: appliedFilter(spec.where) }] : []),
      series_filters_truncated: false,
      groups: [...planned.map(group => ({ name: group.name, offset_days: group.offset,
        when: group.when.map(condition => condition.cutoff), truncated: false })),
      { name: rest ? 'no qualifying record' : 'all days' }],
      groups_truncated: false,
      outcomes, outcomes_truncated: false,
      ...(correlate ? { correlate: { ...correlate, lag_days: correlate.lag_days ?? 0 } } : {}),
    },
    series_truncated: false,
  };
  if (Buffer.byteLength(JSON.stringify(result)) > queryOutputBytes) {
    throw new Refusal('Query response exceeds its size budget. Use fewer series or a narrower date range.');
  }
  return result;
}
