import { ingest } from '../ingest.ts';
import type { AdapterSource } from '../input.ts';
import { count, watchReport } from './watch-report.ts';
import type { plan } from './watch.ts';

type Dispositions = Awaited<ReturnType<typeof ingest>>;
type Note = Dispositions['refused'][number];
const publicReasons = new Set([
  'The event was edited locally', 'The observation was edited locally', 'The child observation was edited locally',
  'The source omitted a locally edited child observation', 'The source omitted a locally edited standalone observation',
  'Converted value is outside the finite number range',
]);

function privateNoteCounts(notes: Note[]) {
  const counts = Object.create(null) as Record<string, number>;
  for (const { source_key, reason: text } of notes) {
    let reason = text;
    const prefix = /^(Unknown (?:event_kind|metric)|Wrong value type for) /.exec(reason)?.[1];
    if (source_key && reason.startsWith(`Source key ${source_key} belongs to a different kind (`)) {
      reason = 'Source key [redacted] belongs to a different kind ([redacted], received [redacted])';
    } else if (/^Imported (?:child|observation) .* is attached to a different parent$/.test(reason)) {
      reason = `Imported ${reason.startsWith('Imported child ') ? 'child' : 'observation'} [redacted] is attached to a different parent`;
    } else if (prefix) {
      reason = `${prefix} [redacted]`;
    } else if (reason.startsWith('No conversion from ')) {
      reason = 'No conversion from [redacted] to [redacted]';
    } else if (!publicReasons.has(reason)) {
      reason = '[redacted]';
    }
    count(counts, reason);
  }
  return counts;
}

function failureReason(error: unknown, dryRun: boolean): string {
  if (dryRun) return error instanceof Error ? error.message : String(error);
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'WATCH_DIGEST_MISMATCH': return 'Watch spool digest mismatch';
    case 'PRIVATE_PATH_TYPE': return 'Expected a regular private spool file or directory';
    case 'PRIVATE_PATH_MODE': return 'Private storage permissions are invalid';
    case 'PRIVATE_PATH_OWNER': return 'Private storage must be owned by the current user';
    case 'ENOENT': return 'Required file or directory is missing';
    case 'ELOOP': return 'Unexpected symbolic link';
    case 'EACCES':
    case 'EPERM': return 'Permission denied';
    case 'EIO': return 'Input/output error';
    case 'ERR_SQLITE_ERROR': return 'SQLite error [redacted]';
    default: return 'Import error [redacted]';
  }
}

export async function importWatch(adapter: { source: AdapterSource; plan: typeof plan }, dryRun: boolean) {
  const started = new Date();
  const startMs = performance.now();
  const mapper = watchReport();
  const summary = () => ({
    operation: 'watch_import', started_at: started.toISOString(), duration_ms: Math.round(performance.now() - startMs),
  });
  let phase: 'scan' | 'preview' | 'commit' = 'scan';
  try {
    const { items, vocabulary, representedStandalones, mapper: completedMapper } = await adapter.plan(mapper);
    async function* read() {
      yield* items;
    }
    phase = 'preview';
    const options = { vocabulary, representedStandalones };
    let result = await ingest(adapter.source, read(), { ...options, dry_run: true });
    let outcome: 'preview-only' | 'committed' = 'preview-only';
    if (!dryRun && result.counts.some(count => count.stored > 0 || count.changed > 0 || count.removed > 0)) {
      phase = 'commit';
      result = await ingest(adapter.source, read(), options);
      outcome = 'committed';
    }
    const completed = { ...summary(), phase, outcome };
    console.error(JSON.stringify({
      ...completed, refused_items: result.refused.length, conflict_count: result.conflicts.length,
      refused: privateNoteCounts(result.refused), conflicts: privateNoteCounts(result.conflicts),
    }));
    return { ...completed, mapper: completedMapper, ...result };
  } catch (error) {
    const failed = { ...summary(), outcome: 'failed' as const, phase };
    console.error(JSON.stringify({ ...failed, reason: failureReason(error, false) }));
    return { ...failed, mapper, reason: failureReason(error, true) };
  }
}
