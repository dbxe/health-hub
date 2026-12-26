import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { openServiceDatabase } from './db.ts';
import { ingest, type SourceAdapter } from './ingest.ts';
import { adapterSource, type ImportItem } from './input.ts';
import { vocabularySchema } from './vocabulary.ts';

const adapterModule = z.object({
  default: z.unknown(),
});
const adapterShape = z.object({
  source: adapterSource,
  vocabulary: vocabularySchema.optional(),
  read: z.custom<SourceAdapter['read']>(value => typeof value === 'function', 'Expected an adapter read function'),
});

export const plannedImport = Symbol.for('health-hub.plannedImport');
export type PlannedImport = (dryRun: boolean) => Promise<{ outcome: 'preview-only' | 'committed' | 'failed' }>;

export async function importAdapter(file: string, dryRun: boolean) {
  const database = openServiceDatabase();
  let adapter: z.output<typeof adapterShape>;
  let receiver: unknown;
  let runPlan: PlannedImport | undefined;
  try {
    const imported: unknown = await import(pathToFileURL(resolve(file)).href);
    receiver = adapterModule.parse(imported).default;
    adapter = adapterShape.parse(receiver);
    if (receiver && typeof receiver === 'object' && plannedImport in receiver) {
      const capability = receiver[plannedImport];
      if (typeof capability === 'function') runPlan = capability as PlannedImport;
    }
  } catch (error) {
    database.close();
    throw error;
  }
  if (runPlan) {
    database.close();
    return runPlan.call(receiver, dryRun);
  }
  async function* read(): AsyncIterable<ImportItem> {
    yield* adapter.read.call(receiver, undefined);
  }
  return ingest(adapter.source, read(), { dry_run: dryRun, vocabulary: adapter.vocabulary }, database);
}
