const minute = 60_000;
const dayMs = 86_400_000;

export type Precision = 'exact' | 'approx' | 'day';
export type TimeSettings = { zone: string; dayStartHour: number };
export type ResolvedTime = { instant: number; offset: number; assumed: boolean };
export type StoredTime = {
  start_utc: string;
  end_utc: string | null;
  start_offset_min: number;
  end_offset_min: number | null;
  tz_assumed: number;
  time_precision: Precision;
  day: string;
};

export function isDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function canonicalZone(zone: string): string | undefined {
  if (/^[+-]/.test(zone)) return;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return;
  }
}

export function isZone(zone: string): boolean {
  return canonicalZone(zone) !== undefined;
}

function offsetAt(instant: number, zone: string): number {
  const formatter = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' });
  const label = formatter.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value;
  if (label === 'GMT') return 0;
  const match = label && /^GMT([+-])(\d{2}):(\d{2})$/.exec(label);
  if (!match) throw new RangeError(`Zone ${zone} has an offset that cannot be stored in minutes`);
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

function wallTime(wall: number, zone: string): ResolvedTime {
  const offsets = new Set([-dayMs, 0, dayMs].map(delta => offsetAt(wall + delta, zone)));
  const candidates = Array.from(offsets, offset => {
    const instant = wall - offset * minute;
    const actual = offsetAt(instant, zone);
    return { instant, offset: actual, shift: instant + actual * minute - wall };
  });
  // Compatible disambiguation: the first exact instant in a fold, or the
  // earliest local time obtained by shifting forward through a gap.
  const match = candidates.filter(item => item.shift >= 0)
    .sort((a, b) => a.shift - b.shift || a.instant - b.instant)[0];
  if (!match) throw new RangeError(`No local time could be resolved in ${zone}`);
  return { instant: match.instant, offset: match.offset, assumed: true };
}

export function resolveTime(value: string, zone: string, now: Date): ResolvedTime {
  if (value === 'now') {
    const instant = now.getTime();
    return { instant, offset: offsetAt(instant, zone), assumed: true };
  }
  if (/T\d{2}:\d{2}:\d{2}\.\d{4}/i.test(value)) {
    throw new RangeError('Use at most three fractional-second digits');
  }
  if (value.startsWith('0000-')) throw new RangeError('Use a timestamp whose logical day falls in years 0001 to 9999');
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i.exec(value);
  if (!match?.[1] || !isDay(match[1])) throw new RangeError(`Invalid timestamp ${value}`);
  const wall = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4] ?? '00'}${match[5] ?? ''}Z`);
  const explicit = match[6];
  if (explicit?.toUpperCase() === 'Z') return { instant: wall, offset: 0, assumed: false };
  if (!explicit) return wallTime(wall, zone);
  const parts = explicit.replace(':', '');
  const offset = (parts[0] === '-' ? -1 : 1) * (Number(parts.slice(1, 3)) * 60 + Number(parts.slice(3)));
  return { instant: wall - offset * minute, offset, assumed: false };
}

function dateAt(instant: number, offset: number, shiftHour = 0): string {
  return new Date(instant + (offset - shiftHour * 60) * minute).toISOString().slice(0, 10);
}

export function localDay(instant: Date, zone: string): string {
  return dateAt(instant.getTime(), offsetAt(instant.getTime(), zone));
}

export function localMidnight(day: string, zone: string, following = false): string {
  const wall = Date.parse(`${day}T00:00:00Z`) + (following ? dayMs : 0);
  return new Date(wallTime(wall, zone).instant).toISOString();
}

export function storedWall(iso: string, offset: number): string {
  return new Date(Date.parse(iso) + offset * minute).toISOString().slice(0, -1);
}

export function recordTime(
  input: { start: string; end?: string; tz?: string; precision?: Precision; nominal?: string },
  settings: TimeSettings,
  now: Date,
): StoredTime {
  const zone = input.tz ?? settings.zone;
  const precision = input.precision ?? 'exact';
  if (precision === 'day' && !isDay(input.start)) throw new RangeError('Day precision requires a YYYY-MM-DD start');
  const start = resolveTime(precision === 'day' ? `${input.start}T${input.nominal ?? '12:00'}` : input.start, zone, now);
  const end = input.end === undefined ? undefined : resolveTime(input.end, zone, now);
  return timeFields(start, end, precision, settings, precision === 'day' ? input.start : undefined);
}

export function timeFields(
  start: ResolvedTime, end: ResolvedTime | undefined, precision: Precision, settings: TimeSettings, day?: string,
): StoredTime {
  if (end && end.instant < start.instant) throw new RangeError('End precedes start');
  const logicalDay = day ?? dateAt(start.instant, start.offset, settings.dayStartHour);
  if (!isDay(logicalDay)) throw new RangeError('Use a timestamp whose logical day falls in years 0001 to 9999');
  return {
    start_utc: new Date(start.instant).toISOString(),
    end_utc: end ? new Date(end.instant).toISOString() : null,
    start_offset_min: start.offset,
    end_offset_min: end?.offset ?? null,
    tz_assumed: Number(start.assumed || (end?.assumed ?? false)),
    time_precision: precision,
    day: logicalDay,
  };
}
