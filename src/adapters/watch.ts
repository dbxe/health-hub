import { isDeepStrictEqual } from 'node:util';
import starter from '../../vocabulary/starter.json' with { type: 'json' };
import { plannedImport, type PlannedImport } from '../import-adapter.ts';
import type { RepresentedStandalones, SourceAdapter } from '../ingest.ts';
import type { Child, ImportItem } from '../input.ts';
import { dataHome } from '../private-storage.ts';
import { isDay, isZone } from '../time.ts';
import { vocabularySchema, type VocabularyFile } from '../vocabulary.ts';
import { readWatchBodies, watchPaths } from '../watch-spool.ts';
import { importWatch } from './watch-import.ts';
import {
  addCandidate, finite, integer, isPoint, isVital, pointTypes, selectRecords, stageMetrics, uuid,
  type CurrentRecord, type IndividualBasis, type PointType, type RecordGroups, type VitalType,
} from './watch-records.ts';
import { count, exclude, watchReport, watchSource, type WatchReport } from './watch-report.ts';
import {
  array, civilOffset, compareTime, coreTime, elapsedSeconds, instant, nonempty, object, parseDelivery, type Instant,
} from './watch-wire.ts';

const dailyFields = {
  steps: { metric: 'steps', unit: 'count', valid: integer },
  total_calories: { metric: 'total_energy_expenditure', unit: 'kcal', valid: finite },
} as const;

const dependencies = vocabularySchema.parse({
  event_kinds: starter.event_kinds.filter(entry => ['sleep', 'workout'].includes(entry.key)),
  metrics: starter.metrics.filter(entry => ['sleep_deep_min', 'steps', 'resting_heart_rate', 'body_mass'].includes(entry.key)),
});
const vocabulary: NonNullable<SourceAdapter['vocabulary']> = {
  event_kinds: dependencies.event_kinds,
  metrics: [
    ...dependencies.metrics,
    ...[stageMetrics.light, stageMetrics.rem, stageMetrics.awake,
      { key: 'sleep_asleep_min', name: 'Time asleep', description: 'Duration of the light, deep and REM sleep stages combined' }]
      .map((entry): VocabularyFile['metrics'][number] => ({
        ...entry, category: 'sleep', unit: 'min', value_type: 'number', daily_reducer: 'sum',
      })),
    { key: 'total_energy_expenditure', name: 'Total energy expenditure', description: 'Total energy expended during the day',
      category: 'activity', unit: 'kcal', value_type: 'number', daily_reducer: 'sum' },
    { key: 'heart_rate_variability_rmssd', name: 'Heart rate variability (RMSSD)',
      description: 'Timestamped heart rate variability (RMSSD) reading',
      category: 'vital', unit: 'ms', value_type: 'number', daily_reducer: 'last' },
    { key: 'respiratory_rate', name: 'Respiratory rate', description: 'Timestamped respiratory rate reading',
      category: 'vital', unit: 'breaths/min', value_type: 'number', daily_reducer: 'last' },
    { key: 'sleep_heart_rate_variability_rmssd', name: 'Night sleep heart rate variability (RMSSD)',
      description: 'Mean heart rate variability (RMSSD) during night sleep',
      category: 'sleep', unit: 'ms', value_type: 'number', daily_reducer: 'last' },
    { key: 'sleep_respiratory_rate', name: 'Night sleep respiratory rate',
      description: 'Mean respiratory rate during night sleep',
      category: 'sleep', unit: 'breaths/min', value_type: 'number', daily_reducer: 'last' },
    { key: 'vo2_max', name: 'VO2 max', description: 'Maximum oxygen uptake relative to body mass',
      category: 'vital', unit: 'mL/kg/min', value_type: 'number', daily_reducer: 'last' },
  ],
};

type DailySnapshot = { zone: unknown; steps?: unknown; total_calories?: unknown };
type DailyGroup = { sequence: number; copies: DailySnapshot[] };
type Packet = { value: number; count: number; min: number; max: number; offset: number; complete?: false };
type PacketGroup = { type: VitalType; time: Instant; copies: Packet[] };
type Contribution = { key: string; time: Instant; offset: number; value: number; count: number;
  basis: IndividualBasis; used?: boolean };
type Contributions = Record<VitalType, Contribution[]>;

type Scan = {
  report: WatchReport;
  raw: RecordGroups;
  daily: Map<string, DailyGroup>;
  packets: Map<string, PacketGroup>;
  builds: Map<string, { time: Instant; highest: number; lowest: number }>;
};

const annotations = new Set([
  'source', 'timestamp', 'app_version', 'test', 'message', 'writeback', 'timezone', 'sequence', '_diagnostics',
  '_resolutions', 'backfill', 'window_start', 'window_end', 'window_complete',
]);
const ignoredTypes = new Set(['heart_rate', 'active_calories', 'oxygen_saturation']);

function dailyRow(scan: Scan, row: unknown, sequence: number, zone: unknown) {
  if (!object(row) || typeof row.date !== 'string' || !isDay(row.date)) {
    exclude(scan.report, 'daily_totals', 'invalid_record');
    return;
  }

  const snapshot = { zone, steps: row.steps, total_calories: row.total_calories };
  const current = scan.daily.get(row.date);
  if (!current || sequence > current.sequence) {
    count(scan.report.superseded, 'daily_totals', current?.copies.length ?? 0);
    scan.daily.set(row.date, { sequence, copies: [snapshot] });
  } else if (sequence === current.sequence) {
    current.copies.push(snapshot);
  } else {
    count(scan.report.superseded, 'daily_totals');
  }
}

function hourBounds(startValue: unknown, endValue: unknown): Instant | undefined {
  const start = instant(startValue);
  const end = instant(endValue);
  if (start && end && start.nanos === 0 && end.nanos === 0 &&
      start.seconds % 3600 === 0 && end.seconds - start.seconds === 3600) return start;
}

function sources(value: unknown): value is string[] {
  return array(value) && value.every(nonempty);
}

function packetRow(scan: Scan, type: VitalType, row: unknown, sequence: number) {
  const time = object(row) && hourBounds(row.bucket_start, row.bucket_end);
  if (!object(row) || !time) {
    exclude(scan.report, type, 'invalid_record');
    return;
  }
  const { avg, min, max, sample_count, sources: writers, complete, metadata } = row;
  if (complete !== undefined && complete !== false) {
    exclude(scan.report, type, 'unsupported_type');
    return;
  }
  if (!finite(avg) || !finite(min) || !finite(max) || min > avg || avg > max ||
      !integer(sample_count) || sample_count <= 0 || (writers !== undefined && !sources(writers)) ||
      (metadata !== undefined && !object(metadata))) {
    exclude(scan.report, type, 'invalid_record');
    return;
  }
  const wireOffset = object(metadata) ? metadata.start_zone_offset : undefined;
  const offset = civilOffset(wireOffset);
  if (offset === undefined || !coreTime(time, offset)) {
    exclude(scan.report, type, wireOffset === undefined ? 'missing_offset' : 'invalid_record');
    return;
  }
  const packet: Packet = { value: avg, min, max, count: sample_count, offset, complete };
  const utc = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
  const key = JSON.stringify(['packet', type, String(sequence), utc(time.seconds), utc(time.seconds + 3600)]);
  const group = scan.packets.get(key);
  if (group) group.copies.push(packet);
  else scan.packets.set(key, { type, time, copies: [packet] });
}

function validDetail(type: 'steps' | 'total_calories', row: unknown, hourly: boolean): boolean {
  if (!object(row)) return false;
  const value = hourly ? row.total : type === 'steps' ? row.count : row.calories;
  const valid = dailyFields[type].valid;
  if (!valid(value) || value < 0) return false;
  if (hourly) {
    return !!hourBounds(row.bucket_start, row.bucket_end) && integer(row.sample_count) && row.sample_count > 0 &&
      sources(row.sources) && typeof row.complete === 'boolean';
  }
  const start = instant(row.start_time);
  const end = instant(row.end_time);
  return uuid(row.uuid) && nonempty(row.source) && !!start && !!end && compareTime(start, end) < 0;
}

function readSeries(scan: Scan, type: string, raw: unknown, hint: unknown, sequence: number, zone: unknown) {
  const { report } = scan;
  const known = type === 'sleep' || type === 'exercise' || type === 'daily_totals' || type === 'deleted_records' ||
    type === 'steps' || type === 'total_calories' || isPoint(type);
  const label = known || ignoredTypes.has(type) ? type : 'unmapped';
  if (!array(raw)) {
    exclude(report, label, 'invalid_series');
    return;
  }
  count(report.input_rows, label, raw.length);
  if (!known) {
    exclude(report, label, 'unsupported_type', raw.length);
    return;
  }

  const hourly = hint === '1h';
  if (hint !== undefined && (!hourly || (type !== 'steps' && type !== 'total_calories' && !isVital(type)))) {
    exclude(report, type, 'unsupported_resolution', raw.length || 1);
    return;
  }

  for (const row of raw) {
    if (!hourly && object(row) && (Object.hasOwn(row, 'bucket_start') || Object.hasOwn(row, 'bucket_end'))) {
      exclude(report, type, 'invalid_record');
    } else if (type === 'deleted_records') {
      const deletion = object(row) && nonempty(row.type) && uuid(row.uuid);
      exclude(report, type, deletion ? 'source_deletion' : 'invalid_record');
    } else if (type === 'daily_totals') {
      dailyRow(scan, row, sequence, zone);
    } else if (type === 'steps' || type === 'total_calories') {
      exclude(report, type, validDetail(type, row, hourly) ? 'detail_only' : 'invalid_record');
    } else if (hourly && isVital(type)) {
      packetRow(scan, type, row, sequence);
    } else if (type === 'sleep' || type === 'exercise' || isPoint(type)) {
      addCandidate(scan.raw, report, type, row);
    }
  }
}

function readEnvelope(scan: Scan, value: unknown) {
  const { report } = scan;
  if (!object(value) || value.source !== watchSource.key || typeof value.app_version !== 'string') {
    exclude(report, 'delivery', 'invalid_delivery');
    return;
  }
  const series = Object.entries(value).filter(([key]) => !annotations.has(key));
  if (value.test === true) {
    if (series.length === 0) report.pings++;
    else exclude(report, 'delivery', 'invalid_delivery');
    return;
  }
  const { timezone, sequence, _resolutions } = value;
  if (!integer(sequence) || sequence < 0) {
    exclude(report, 'delivery', 'invalid_delivery');
    return;
  }
  report.data_envelopes++;
  if (typeof timezone !== 'string' || !isZone(timezone)) exclude(report, 'timezone', 'invalid_series');
  const time = instant(value.timestamp);
  if (!time) exclude(report, 'timestamp', 'invalid_series');
  else {
    const key = `${time.seconds}:${time.nanos}`;
    const build = scan.builds.get(key);
    if (build) {
      build.lowest = Math.min(build.lowest, sequence);
      build.highest = Math.max(build.highest, sequence);
    } else scan.builds.set(key, { time, lowest: sequence, highest: sequence });
  }
  if (_resolutions !== undefined && !object(_resolutions)) exclude(report, '_resolutions', 'invalid_series');
  for (const [type, rows] of series) {
    const hint = object(_resolutions) && Object.hasOwn(_resolutions, type) ? _resolutions[type] : undefined;
    readSeries(scan, type, rows, hint, sequence, timezone);
  }
}

function* dailyItems(scan: Scan): Iterable<ImportItem> {
  const { report } = scan;
  for (const date of [...scan.daily.keys()].sort()) {
    const copies = scan.daily.get(date)!.copies;
    const distinct: DailySnapshot[] = [];
    for (const snapshot of copies) {
      if (distinct.some(existing => isDeepStrictEqual(existing, snapshot))) count(report.duplicates, 'daily_totals');
      else distinct.push(snapshot);
    }
    const snapshot = distinct[0]!;
    if (distinct.length !== 1) {
      exclude(report, 'daily_totals', 'ambiguous_daily_value');
      continue;
    }
    if (typeof snapshot.zone !== 'string' || !isZone(snapshot.zone)) {
      exclude(report, 'daily_totals.timezone', 'invalid_series');
      continue;
    }
    for (const field of ['steps', 'total_calories'] as const) {
      const { metric, unit, valid } = dailyFields[field];
      const value = snapshot[field];
      if (valid(value) && value >= 0) {
        report.daily_snapshot_dates[metric].push(date);
        count(report.accepted, metric);
        yield {
          type: 'observation', source_key: JSON.stringify(['day', metric, date]),
          data: { metric, value, unit, at: date, tz: snapshot.zone, time_precision: 'day', basis: 'imported' },
        };
      } else {
        exclude(report, metric, value === undefined ? 'missing_field' : 'invalid_record');
      }
    }
  }
}

type Reading = {
  type: PointType;
  time: Instant;
  at: string;
  value: number;
  basis: IndividualBasis;
};

function* standaloneItems(points: Map<string, Reading[]>, report: WatchReport): Iterable<ImportItem> {
  for (const [key, readings] of points) {
    const latest = readings.reduce((a, b) => compareTime(a.time, b.time) >= 0 ? a : b);
    const { metric, unit } = pointTypes[latest.type];
    const distinct: Reading[] = [];
    for (const reading of readings) {
      if (compareTime(reading.time, latest.time) !== 0) count(report.superseded, latest.type);
      else if (distinct.some(other => other.at === reading.at && other.value === reading.value &&
          other.basis === reading.basis)) count(report.duplicates, latest.type);
      else distinct.push(reading);
    }
    if (distinct.length !== 1) {
      exclude(report, latest.type, 'ambiguous_daily_value');
      continue;
    }
    count(report.accepted, latest.type);
    yield { type: 'observation', source_key: key, data: {
      metric, unit, time_precision: 'exact', at: latest.at, value: latest.value, basis: latest.basis,
    } };
  }
}

function addPackets(scan: Scan, vitals: Contributions) {
  for (const [key, { type, time, copies }] of scan.packets) {
    const distinct: Packet[] = [];
    for (const copy of copies) {
      if (distinct.some(packet => isDeepStrictEqual(packet, copy))) count(scan.report.duplicates, type);
      else distinct.push(copy);
    }
    const packet = distinct[0]!;
    if (distinct.length === 1) {
      count(scan.report.accepted, type);
      vitals[type].push({ key, time, offset: packet.offset, value: packet.value, count: packet.count, basis: 'imported' });
    } else exclude(scan.report, type, 'ambiguous_packet');
  }
}

function lowerBound(values: Contribution[], time: Instant): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (compareTime(values[mid]!.time, time) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function child(parent: string, metric: string, value: number, unit: string): Child {
  // A session key is already a compact JSON array.
  return { source_key: `${parent.slice(0, -1)},${JSON.stringify(metric)}]`, metric, value, unit, basis: 'computed' };
}

function sleepChildren(
  session: CurrentRecord, report: WatchReport, vitals: Contributions, represented: Map<string, string[]>,
): Child[] {
  const { stages, start, end, key } = session;
  const children: Child[] = [];
  if (session.content.type === 'sleep' && session.content.nap) {
    const rows = stages && ('rows' in stages ? stages.rows : stages.invalid);
    if (array(rows)) exclude(report, 'sleep', 'nap_stage', rows.length);
    else if (stages) exclude(report, 'sleep', 'invalid_stages');
    return children;
  }
  if (stages && 'rows' in stages && stages.complete) {
    const seconds = new Map<string, number>();
    for (const row of stages.rows) {
      seconds.set(row.label, (seconds.get(row.label) ?? 0) + elapsedSeconds(row.start, row.end));
    }
    for (const [stage, { key: metric }] of Object.entries(stageMetrics)) {
      children.push(child(key, metric, (seconds.get(stage) ?? 0) / 60, 'min'));
    }
    const asleep = (seconds.get('light') ?? 0) + (seconds.get('deep') ?? 0) + (seconds.get('rem') ?? 0);
    children.push(child(key, 'sleep_asleep_min', asleep / 60, 'min'));
  } else {
    exclude(report, 'sleep', 'invalid_stages');
  }

  for (const type of ['heart_rate_variability', 'respiratory_rate'] as const) {
    const values = vitals[type];
    const from = lowerBound(values, start);
    const to = lowerBound(values, end!);
    if (from === to) continue;
    let weighted = 0;
    let samples = 0;
    let max = 0;
    const keys: string[] = [];
    for (let index = from; index < to; index++) {
      const contribution = values[index]!;
      contribution.used = true;
      keys.push(contribution.key);
      weighted += contribution.value * contribution.count;
      samples += contribution.count;
      max = Math.max(max, Math.abs(contribution.value));
    }
    let mean = weighted / samples;
    if (!Number.isFinite(mean)) {
      // Scale large finite readings before multiplying to avoid overflow.
      mean = 0;
      for (let index = from; index < to; index++) {
        const { value, count } = values[index]!;
        mean += (value / max) * (count / samples);
      }
      mean = Math.max(-1, Math.min(mean, 1)) * max;
    }
    const { metric, unit } = pointTypes[type];
    const observation = child(key, `sleep_${metric}`, mean, unit);
    represented.set(observation.source_key!, keys);
    children.push(observation);
  }
  return children;
}

function countOverlaps(events: CurrentRecord[]): number {
  const nights = events.filter(event => event.content.type === 'sleep' && !event.content.nap);
  const starts = nights.map(event => event.start).sort(compareTime);
  const ends = nights.map(event => event.end!).sort(compareTime);
  let ended = 0;
  let pairs = 0;
  for (const [index, start] of starts.entries()) {
    while (ends[ended] && compareTime(ends[ended]!, start) <= 0) ended++;
    pairs += index - ended;
  }
  return pairs;
}

function reduce(scan: Scan): { items: ImportItem[]; representedStandalones: RepresentedStandalones } {
  const { report } = scan;
  const points = new Map<string, Reading[]>();
  const events: CurrentRecord[] = [];
  const vitals: Contributions = { heart_rate_variability: [], respiratory_rate: [] };
  for (const record of selectRecords(scan.raw, report)) {
    const { content, start, startOffset } = record;
    if (content.type === 'sleep' || content.type === 'exercise') {
      count(report.accepted, content.type);
      events.push(record);
    } else if (isVital(content.type)) {
      count(report.accepted, content.type);
      vitals[content.type].push({
        key: record.key, time: start, offset: startOffset!, value: content.value, count: 1, basis: content.basis,
      });
    } else {
      const at = coreTime(start, startOffset)!;
      const key = JSON.stringify(['day', pointTypes[content.type].metric, at.slice(0, 10)]);
      const reading = { ...content, at, time: start };
      const group = points.get(key);
      if (group) group.push(reading);
      else points.set(key, [reading]);
    }
  }
  addPackets(scan, vitals);
  for (const contributions of Object.values(vitals)) {
    contributions.sort((a, b) => compareTime(a.time, b.time) || a.count - b.count || a.value - b.value);
  }
  report.overlapping_nights = countOverlaps(events);
  const items = [...dailyItems(scan), ...standaloneItems(points, report)];
  const representedStandalones = new Map<string, Map<string, string[]>>();
  for (const event of events) {
    const { key, content, start, end, startOffset, endOffset } = event;
    if (content.type !== 'sleep' && content.type !== 'exercise') continue;
    for (const field of event.optional) exclude(report, `exercise.${field}`, 'optional_detail');
    const represented = new Map<string, string[]>();
    items.push({
      type: 'event', source_key: key,
      data: {
        kind: content.type === 'sleep' ? 'sleep' : 'workout', basis: content.basis, time_precision: 'exact',
        start: coreTime(start, startOffset)!, end: coreTime(end!, endOffset)!,
        attributes: content.type === 'exercise'
          ? { activity: content.activity, activity_code: content.code, ...(content.method === undefined
            ? {} : { recording_method: content.method }) }
          : { nap: content.nap },
        observations: content.type === 'sleep' ? sleepChildren(event, report, vitals, represented) : [],
      },
    });
    if (represented.size > 0) representedStandalones.set(key, represented);
  }
  for (const type of ['heart_rate_variability', 'respiratory_rate'] as const) {
    const { metric, unit } = pointTypes[type];
    for (const contribution of vitals[type]) {
      if (contribution.used) continue;
      const { key, time, offset, value, basis } = contribution;
      items.push({ type: 'observation', source_key: key, data: {
        metric, unit, at: coreTime(time, offset)!, time_precision: 'exact', value, basis,
      } });
    }
  }
  items.sort((a, b) => a.source_key < b.source_key ? -1 : Number(a.source_key > b.source_key));
  return { items, representedStandalones };
}

export async function plan(report = watchReport()) {
  const scan: Scan = { report, daily: new Map(), raw: new Map(), packets: new Map(), builds: new Map() };
  try {
    for await (const body of readWatchBodies(watchPaths(dataHome()))) {
      report.files_scanned++;
      const parsed = parseDelivery(body);
      if (!parsed) exclude(report, 'delivery', 'invalid_delivery');
      else readEnvelope(scan, parsed.value);
    }
    return { ...reduce(scan), vocabulary, mapper: report };
  } finally {
    let prior = -1;
    for (const build of [...scan.builds.values()].sort((a, b) => compareTime(a.time, b.time))) {
      if (build.lowest < prior) report.sequence_reversals++;
      prior = Math.max(prior, build.highest);
    }
    const { daily_snapshot_dates, ...counts } = report;
    console.error(JSON.stringify({
      operation: 'watch_mapper', ...counts,
      daily_snapshot_counts: {
        steps: daily_snapshot_dates.steps.length,
        total_energy_expenditure: daily_snapshot_dates.total_energy_expenditure.length,
      },
    }));
  }
}

const adapter = {
  source: watchSource,
  vocabulary,
  plan,
  [plannedImport](dryRun) {
    return importWatch(this, dryRun);
  },
  async *read() {
    yield* (await plan()).items;
  },
} satisfies SourceAdapter & { plan: typeof plan; [plannedImport]: PlannedImport };

export default adapter;
