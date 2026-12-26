import { isDeepStrictEqual } from 'node:util';
import { count, exclude, type WatchReport } from './watch-report.ts';
import {
  array, civilOffset, compareTime, coreTime, elapsedFloor, instant, nonempty, object, type Instant, type WireObject,
} from './watch-wire.ts';

export const pointTypes = {
  resting_heart_rate: { field: 'bpm', metric: 'resting_heart_rate', unit: 'bpm' },
  heart_rate_variability: { field: 'heart_rate_variability_millis', metric: 'heart_rate_variability_rmssd', unit: 'ms' },
  respiratory_rate: { field: 'rate', metric: 'respiratory_rate', unit: 'breaths/min' },
  vo2_max: { field: 'vo2_ml_per_min_per_kg', metric: 'vo2_max', unit: 'mL/kg/min' },
  weight: { field: 'kilograms', metric: 'body_mass', unit: 'kg' },
} as const;

export type PointType = keyof typeof pointTypes;
export type VitalType = 'heart_rate_variability' | 'respiratory_rate';
export type RawType = PointType | 'sleep' | 'exercise';

export const isPoint = (type: string): type is PointType => Object.hasOwn(pointTypes, type);
export const isVital = (type: string): type is VitalType => type === 'heart_rate_variability' || type === 'respiratory_rate';

const admittedWriter = 'com.fitbit.FitbitMobile';
const optionalExerciseFields = ['title', 'segments', 'laps', 'kcal', 'meters'];

export const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

export function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

export const stageMetrics = {
  light: { key: 'sleep_light_min', name: 'Light sleep', description: 'Duration of the light sleep stage' },
  deep: { key: 'sleep_deep_min', name: 'Deep sleep', description: 'Duration of the deep sleep stage' },
  rem: { key: 'sleep_rem_min', name: 'REM sleep', description: 'Duration of the REM sleep stage' },
  awake: { key: 'sleep_awake_min', name: 'Awake time during sleep', description: 'Duration of the awake stage during night sleep' },
} as const;

type Stage = { start: Instant; end: Instant; label: string };
type Stages = { rows: Stage[]; complete: boolean } | { invalid: unknown };

export type IndividualBasis = 'imported' | 'device' | 'self_report';
type Content = { basis: IndividualBasis } & (
  | { type: 'sleep'; nap: boolean }
  | { type: 'exercise'; code: string; activity: string; method?: string }
  | { type: PointType; value: number }
);

type Projection = {
  content: Content;
  start: Instant;
  end?: Instant;
  startOffset?: number;
  endOffset?: number;
  stages?: Stages;
};

type Candidate = {
  modified?: Instant;
  clientId?: string;
  version?: bigint;
  projection?: Projection;
  optional?: string[];
};

export type CurrentRecord = Projection & { key: string; optional: string[] };
export type RecordGroups = Map<string, { type: RawType; copies: Candidate[] }>;

function readStages(raw: unknown, start: Instant, end: Instant): Stages {
  if (raw === undefined) return { rows: [], complete: false };
  if (!array(raw)) return { invalid: raw };
  const rows: Stage[] = [];
  for (const row of raw) {
    const from = object(row) && instant(row.start_time);
    const to = object(row) && instant(row.end_time);
    if (!object(row) || !from || !to || compareTime(from, to) >= 0 ||
        row.duration_seconds !== elapsedFloor(from, to) || typeof row.stage !== 'string') {
      return { invalid: raw };
    }
    rows.push({ start: from, end: to, label: row.stage });
  }
  rows.sort((a, b) => compareTime(a.start, b.start) || compareTime(a.end, b.end) ||
    (a.label < b.label ? -1 : Number(a.label > b.label)));
  let cursor = start;
  for (const row of rows) {
    if (compareTime(row.start, cursor) !== 0 || !Object.hasOwn(stageMetrics, row.label)) {
      return { rows, complete: false };
    }
    cursor = row.end;
  }
  return { rows, complete: compareTime(cursor, end) === 0 };
}

function readProjection(type: RawType, row: WireObject, metadata: WireObject): Pick<Candidate, 'projection' | 'optional'> {
  const method = metadata.recording_method;
  if (method !== undefined && typeof method !== 'string') return {};
  const basis = method === 'manual' ? 'self_report' :
    method === 'active' || (method === 'automatic' && object(metadata.device)) ? 'device' : 'imported';
  if (isPoint(type)) {
    const start = instant(row.time);
    const startOffset = civilOffset(metadata.zone_offset);
    const value = row[pointTypes[type].field];
    if (!start || (metadata.zone_offset !== undefined && startOffset === undefined) ||
        !coreTime(start, startOffset) || !finite(value) || (type === 'resting_heart_rate' && !integer(value))) return {};
    return { projection: { start, startOffset, content: { type, value, basis } } };
  }

  const end = instant(type === 'sleep' ? row.session_end_time : row.end_time);
  const duration = row.duration_seconds;
  if (!end || !integer(duration)) return {};
  const start = type === 'sleep' ? { ...end, seconds: end.seconds - duration } : instant(row.start_time);
  if (!start || compareTime(start, end) >= 0 || duration !== elapsedFloor(start, end)) return {};
  const startOffset = civilOffset(metadata.start_zone_offset);
  const endOffset = civilOffset(metadata.end_zone_offset);
  if ((metadata.start_zone_offset !== undefined && startOffset === undefined) ||
      (metadata.end_zone_offset !== undefined && endOffset === undefined) ||
      !coreTime(start, startOffset) || !coreTime(end, endOffset)) return {};
  const times = { start, end, startOffset, endOffset };
  if (type === 'sleep') {
    return { projection: {
      ...times, content: { type, nap: duration < 10_800, basis },
      stages: readStages(row.stages, start, end),
    } };
  }

  if (typeof row.type !== 'string' || !/^\d+$/.test(row.type) || !nonempty(row.name)) return {};
  return {
    projection: { ...times, content: { type, basis, code: row.type, activity: row.name, method } },
    optional: optionalExerciseFields.filter(field => Object.hasOwn(row, field)),
  };
}

export function addCandidate(
  groups: RecordGroups, report: WatchReport, type: RawType, row: unknown,
): void {
  if (!object(row) || !uuid(row.uuid) || !nonempty(row.source)) {
    exclude(report, type, 'invalid_record');
    return;
  }
  if (!isPoint(type) && row.source !== admittedWriter) {
    exclude(report, type, 'excluded_writer');
    return;
  }
  const key = JSON.stringify([type, row.source, row.uuid.toLowerCase()]);
  const metadata = object(row.metadata) ? row.metadata : {};
  const modified = instant(metadata.last_modified);
  const clientId = nonempty(metadata.client_record_id) ? metadata.client_record_id : undefined;
  const version = typeof metadata.client_record_version === 'bigint' ? metadata.client_record_version : undefined;
  const badMetadata = (row.metadata !== undefined && !object(row.metadata)) ||
    (metadata.last_modified !== undefined && modified === undefined) ||
    (metadata.client_record_version !== undefined && version === undefined);
  const candidate = {
    modified, clientId, version,
    ...(badMetadata ? {} : readProjection(type, row, metadata)),
  };
  const group = groups.get(key);
  if (group) group.copies.push(candidate);
  else groups.set(key, { type, copies: [candidate] });
}

function includesEvidence(full: Projection, partial: Projection): boolean {
  const { startOffset, endOffset, stages, ...fields } = full;
  const { startOffset: otherStart, endOffset: otherEnd, stages: otherStages, ...otherFields } = partial;
  if (!isDeepStrictEqual(fields, otherFields) ||
      (otherStart !== undefined && startOffset !== otherStart) ||
      (otherEnd !== undefined && endOffset !== otherEnd)) return false;

  if (isDeepStrictEqual(stages, otherStages)) return true;
  if (!stages || !('rows' in stages) || !stages.complete || !otherStages || !('rows' in otherStages)) return false;
  return otherStages.rows.every(row => stages.rows.some(candidate => isDeepStrictEqual(candidate, row)));
}

export function* selectRecords(groups: RecordGroups, report: WatchReport): Iterable<CurrentRecord> {
  for (const [key, { type, copies }] of groups) {
    let remaining = copies;
    const modified = copies.map(copy => copy.modified);
    if (modified.every(time => time !== undefined)) {
      const latest = modified.reduce((a, b) => compareTime(a, b) >= 0 ? a : b);
      remaining = copies.filter(copy => copy.modified && compareTime(copy.modified, latest) === 0);
    }
    const clientId = remaining[0]?.clientId;
    const versions = remaining.map(copy => copy.clientId === clientId ? copy.version : undefined);
    if (clientId !== undefined && versions.every(version => version !== undefined)) {
      const latest = versions.reduce((a, b) => a > b ? a : b);
      remaining = remaining.filter(copy => copy.version === latest);
    }
    count(report.superseded, type, copies.length - remaining.length);

    if (remaining.some(copy => !copy.projection)) {
      exclude(report, type, 'invalid_record');
      continue;
    }

    const distinct: { projection: Projection; optional: Set<string> }[] = [];
    for (const copy of remaining) {
      const projection = copy.projection!;
      const same = distinct.find(candidate => isDeepStrictEqual(candidate.projection, projection));
      if (same) {
        count(report.duplicates, type);
        for (const field of copy.optional ?? []) same.optional.add(field);
      } else {
        distinct.push({ projection, optional: new Set(copy.optional) });
      }
    }
    const full = distinct.find(candidate => distinct.every(other => includesEvidence(candidate.projection, other.projection)));
    if (!full) {
      exclude(report, type, 'ambiguous_revision');
      continue;
    }
    count(report.superseded, type, distinct.length - 1);
    if (full.projection.startOffset === undefined ||
        (full.projection.end !== undefined && full.projection.endOffset === undefined)) {
      exclude(report, type, 'missing_offset');
      continue;
    }
    yield { ...full.projection, key, optional: [...full.optional].sort() };
  }
}
