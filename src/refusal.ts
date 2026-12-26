export class Refusal extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.details = details;
  }
}

export function pathlessImportError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (error.message.startsWith('No database at ')) return 'No database. Run hh init or hh restore first.';
  if (/(?:^|[\s'"(=:[\],])(?:file:\/\/|\/|[a-z]:[\\/]|\\\\)/i.test(error.message)) return fallback;
  return error.message;
}

export function rejectPrototypeKeys(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Object.hasOwn(value, '__proto__')) throw new Refusal('Remove the __proto__ key from the JSON input');
  for (const child of Object.values(value)) rejectPrototypeKeys(child);
}
