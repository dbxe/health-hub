export const watchSource = { key: 'health_connect', name: 'Health Connect' };

export type WatchReport = ReturnType<typeof watchReport>;

export function watchReport() {
  return {
    files_scanned: 0,
    pings: 0,
    data_envelopes: 0,
    input_rows: Object.create(null) as Record<string, number>,
    daily_snapshot_dates: { steps: [] as string[], total_energy_expenditure: [] as string[] },
    accepted: Object.create(null) as Record<string, number>,
    overlapping_nights: 0,
    sequence_reversals: 0,
    duplicates: Object.create(null) as Record<string, number>,
    superseded: Object.create(null) as Record<string, number>,
    exclusions: Object.create(null) as Record<string, Record<string, number>>,
  };
}

export function count(counts: Record<string, number>, key: string, amount = 1): void {
  if (amount > 0) counts[key] = (counts[key] ?? 0) + amount;
}

export function exclude(report: WatchReport, type: string, reason: string, amount = 1): void {
  if (amount > 0) count(report.exclusions[type] ??= Object.create(null) as Record<string, number>, reason, amount);
}
