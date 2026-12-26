import { numberField, textField, type Row, type ServiceDatabase } from './db.ts';
import { canonical, Refusal, rejectPrototypeKeys, type DefineInput, type FindVocabularyInput } from './input.ts';
import { preserveConversions, validateMetricRules, type Conversion } from './units.ts';
import { matchKey } from './vocabulary.ts';

type Vocab = 'metric' | 'event_kind';
type Alias = { alias: string; input_factor?: number };
type Entry = {
  vocab: Vocab;
  id: number;
  key: string;
  row: Row;
  aliases: Alias[];
  conversions: Conversion[];
};
type Match = { entry: Entry; factor?: number };
type MetricInput = NonNullable<DefineInput['metrics']>[number];
type KindInput = NonNullable<DefineInput['event_kinds']>[number];

function lexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function displayNameKey(name: string): string {
  return matchKey(name).replace(/([a-z])-(?=\d)/g, '$1');
}

function distance(left: string, right: string): number {
  const characters = Array.from(right);
  let cost = Array.from({ length: characters.length + 1 }, (_, index) => index);
  for (const [i, a] of Array.from(left).entries()) {
    const next = [i + 1];
    for (const [j, b] of characters.entries()) {
      next.push(Math.min((cost[j + 1] ?? Infinity) + 1, (next[j] ?? Infinity) + 1,
        (cost[j] ?? Infinity) + Number(a !== b)));
    }
    cost = next;
  }
  return cost.at(-1) ?? 0;
}

function describe(entry: Entry, full = false) {
  const aliases = entry.aliases.map(alias => alias.input_factor === undefined ? alias.alias : alias);
  const { codes, ...fields } = entry.row;
  const decoded: unknown = typeof codes === 'string' ? JSON.parse(codes) : null;
  return {
    ...fields,
    key: entry.key,
    ...(codes === undefined ? {} : { codes: decoded }),
    vocab: entry.vocab,
    aliases: full ? aliases : aliases.slice(0, 20),
    aliases_truncated: !full && aliases.length > 20,
    ...(entry.vocab === 'metric' ? {
      conversions: full ? entry.conversions : entry.conversions.slice(0, 100),
      conversions_truncated: !full && entry.conversions.length > 100,
    } : {}),
  };
}

export class Catalog {
  readonly #db: ServiceDatabase;
  readonly #entries: Entry[];
  readonly #matches = new Map<string, Match>();
  readonly #ids = new Map<string, Entry>();

  constructor(db: ServiceDatabase) {
    this.#db = db;
    this.#entries = [
      ...db.rows('metric').map(row => this.#entry('metric', row)),
      ...db.rows('event_kind').map(row => this.#entry('event_kind', row)),
    ];
    for (const row of db.rows('alias')) {
      const entry = this.#ids.get(`${row.vocab}:${row.target_id}`);
      if (!entry) throw new Error(`Alias ${row.alias} points to a missing vocabulary entry`);
      const alias = textField(row, 'alias');
      const factor = row.input_factor;
      entry.aliases.push(typeof factor === 'number' ? { alias, input_factor: factor } : { alias });
      this.#matches.set(textField(row, 'alias_key'), typeof factor === 'number' ? { entry, factor } : { entry });
    }
    for (const row of db.rows('metric_conversion')) {
      const entry = this.#ids.get(`metric:${row.metric_id}`);
      entry?.conversions.push({
        unit: textField(row, 'unit'), factor: numberField(row, 'factor'), offset: numberField(row, 'offset'),
      });
    }
    for (const entry of this.#entries) {
      entry.aliases.sort((a, b) => lexical(matchKey(a.alias), matchKey(b.alias)));
      entry.conversions.sort((a, b) => lexical(a.unit, b.unit));
    }
  }

  #entry(vocab: Vocab, row: Row): Entry {
    const id = numberField(row, 'id');
    const key = textField(row, 'key');
    const entry = { id, vocab, key, row, aliases: [], conversions: [] };
    this.#ids.set(`${vocab}:${id}`, entry);
    this.#matches.set(key, { entry });
    return entry;
  }

  get(vocab: Vocab, id: number): Entry {
    const entry = this.#ids.get(`${vocab}:${id}`);
    if (!entry) throw new Error(`Missing ${vocab} ${id}`);
    return entry;
  }

  match(value: string, vocab?: Vocab): Match | undefined {
    const match = this.#matches.get(matchKey(value));
    return match && (vocab === undefined || match.entry.vocab === vocab) ? match : undefined;
  }

  need(value: string, vocab: Vocab): Match {
    const match = this.match(value, vocab);
    if (!match) throw new Refusal(`Unknown ${vocab} ${value}`, { unresolved: [this.resolve(value, vocab)] });
    return match;
  }

  resolve(name: string, vocab?: Vocab) {
    const match = this.match(name, vocab);
    if (match) return { name, match: match.entry.key, candidates: [], truncated: false };
    return this.#suggest(name, this.#entries.filter(entry => vocab === undefined || entry.vocab === vocab));
  }

  #findName(name: string, entries: Entry[], category: FindVocabularyInput['category']) {
    const owner = this.match(name)?.entry;
    const direct = owner && (category === undefined || owner.row.category === category) ? owner : undefined;
    if (direct && (category !== undefined || direct.vocab === 'event_kind')) {
      return { name, match: direct.key, candidates: [], truncated: false };
    }

    const needle = displayNameKey(name);
    // A letter-number suffix can stand alone on a report, as in B12 for Vitamin B12.
    const abbreviation = /^[a-z]+\d+$/.test(needle);
    const exact = entries.filter(entry => {
      if (entry === direct) return true;
      if (entry.vocab !== 'metric') return false;
      const displayName = displayNameKey(textField(entry.row, 'name'));
      return displayName === needle || (abbreviation && displayName.endsWith(` ${needle}`));
    });
    if (direct && exact.every(entry => entry.row.category === direct.row.category)) {
      return { name, match: direct.key, candidates: [], truncated: false };
    }
    if (exact.length === 1) return { name, match: exact[0]!.key, candidates: [], truncated: false };
    if (exact.length > 1) {
      const candidates = exact.sort((a, b) => lexical(a.key, b.key)).slice(0, 5).map(entry => ({
        key: entry.key, name: entry.row.name, vocab: entry.vocab, category: textField(entry.row, 'category'),
      }));
      return { name, match: null, candidates, truncated: exact.length > 5 };
    }
    return this.#suggest(name, entries);
  }

  #suggest(name: string, entries: Entry[]) {
    const needle = matchKey(name);
    const ranked = entries.flatMap(entry => {
      const near = [entry.key, textField(entry.row, 'name'), ...entry.aliases.map(item => item.alias)].map(matchKey);
      const best = Math.min(...near.map(term => {
        if (term.includes(needle)) return term === needle ? 0 : 1;
        if (Math.abs(term.length - needle.length) > 3) return Infinity;
        return distance(term, needle) + 1;
      }));
      return needle && best <= Math.min(4, 1 + Math.ceil(needle.length / 3)) ? [{ best, entry }] : [];
    }).sort((a, b) => a.best - b.best || lexical(a.entry.key, b.entry.key));
    return {
      name, match: null,
      candidates: ranked.slice(0, 5).map(({ entry }) => ({ key: entry.key, name: entry.row.name, vocab: entry.vocab })),
      truncated: ranked.length > 5,
    };
  }

  find(input: FindVocabularyInput) {
    if (input.names) {
      const entries = this.#entries.filter(entry => input.category === undefined || entry.row.category === input.category);
      return { names: input.names.map(name => this.#findName(name, entries, input.category)), truncated: false };
    }
    const limit = input.limit ?? 100;
    const counts = { metric: this.#db.vocabularyCounts('metric'), event_kind: this.#db.vocabularyCounts('event_kind') };
    const query = input.query ? matchKey(input.query) : '';
    const available = this.#entries.filter(entry => {
      const count = counts[entry.vocab].get(entry.id) ?? 0;
      return (input.cursor === undefined || lexical(entry.key, input.cursor) > 0)
        && (input.category === undefined || entry.row.category === input.category)
        && (input.with_data === undefined || input.with_data === (count > 0))
        && [entry.key, textField(entry.row, 'name'), ...entry.aliases.map(alias => alias.alias)]
          .some(name => matchKey(name).includes(query));
    }).sort((a, b) => lexical(a.key, b.key));
    const entries = available.slice(0, limit);
    const truncated = available.length > limit;
    return {
      entries: entries.map(entry => ({ ...describe(entry), record_count: counts[entry.vocab].get(entry.id) ?? 0 })),
      truncated,
      next_cursor: truncated ? entries.at(-1)?.key ?? null : null,
    };
  }

  define(
    input: DefineInput, at: string, log: (vocab: Vocab, id: number, before: unknown, after: unknown) => void,
    addOnly = false,
  ) {
    const definitions: Array<{ vocab: Vocab; input: MetricInput | KindInput }> = [
      ...(input.metrics ?? []).map(item => ({ vocab: 'metric' as const, input: item })),
      ...(input.event_kinds ?? []).map(item => ({ vocab: 'event_kind' as const, input: item })),
    ];
    const used = new Set<string>();
    const counts = definitions.some(item => item.vocab === 'metric')
      ? this.#db.vocabularyCounts('metric', true) : new Map<number, number>();
    const occupied = new Map(Array.from(this.#matches, ([key, match]) => [key, match.entry]));

    const work = definitions.flatMap(({ vocab, input: item }) => {
      const existing = this.match(item.key, vocab)?.entry;
      const before = existing?.key === item.key ? existing : undefined;
      if (addOnly && before) return [];
      if (used.has(item.key)) throw new Refusal(`Vocabulary key ${item.key} occurs more than once`);
      used.add(item.key);

      const aliases = item.aliases?.map(alias => typeof alias === 'string' ? { alias } : alias)
        .sort((a, b) => lexical(matchKey(a.alias), matchKey(b.alias))) ?? before?.aliases ?? [];
      const replaceAliases = !before || canonical(aliases) !== canonical(before.aliases);
      if (before && replaceAliases) {
        for (const alias of before.aliases) occupied.delete(matchKey(alias.alias));
      }
      const fields: Row = { key: item.key, name: item.name, description: item.description };
      let conversions: Conversion[] = [];
      if ('category' in item) {
        rejectPrototypeKeys(item.codes);
        const fixed = {
          category: item.category, unit: item.unit, value_type: item.value_type, daily_reducer: item.daily_reducer,
        };
        conversions = item.conversions ?? (before?.row.unit === item.unit ? before.conversions : []);
        const recorded = before && (counts.get(before.id) ?? 0) > 0 ? before : undefined;
        if (recorded) {
          for (const [field, value] of Object.entries(fixed)) {
            if (recorded.row[field] !== value) throw new Refusal(`Cannot change ${field} for ${item.key} after it has records`);
          }
        }
        const display = item.display_unit === undefined ? before?.row.display_unit ?? null : item.display_unit;
        validateMetricRules(item.key, item.unit, conversions, typeof display === 'string' ? display : null, aliases, item.daily_reducer);
        if (recorded) conversions = preserveConversions(textField(recorded.row, 'unit'), recorded.conversions, item.unit, conversions);
        conversions = conversions.slice().sort((a, b) => lexical(a.unit, b.unit));
        Object.assign(fields, fixed, {
          display_unit: display,
          codes: item.codes === undefined ? before?.row.codes ?? null : item.codes === null ? null : JSON.stringify(item.codes),
          updated_at: at,
          created_at: before?.row.created_at ?? at,
        });
      }
      const replaceConversions = !before || canonical(conversions) !== canonical(before.conversions);
      return [{ vocab, fields, entry: { vocab, id: before?.id ?? 0, key: item.key, row: fields, aliases, conversions },
        before, replaceAliases, replaceConversions }];
    });

    function reserve(key: string, entry: Entry, allowSame = false) {
      const collision = occupied.get(key);
      if (collision && (!allowSame || collision.id !== entry.id || collision.vocab !== entry.vocab)) {
        const label = (item: Entry) => `${item.vocab === 'metric' ? 'metric' : 'event kind'} "${item.key}"`;
        throw new Refusal(`Vocabulary match key "${key}" collides for ${label(collision)} and ${label(entry)}`,
          { match_key: key, candidates: [{ key: collision.key, name: collision.row.name, vocab: collision.vocab }] });
      }
      occupied.set(key, entry);
    }
    for (const { entry, before } of work) reserve(entry.key, entry, before !== undefined);
    for (const { entry, replaceAliases } of work) {
      if (!replaceAliases) continue;
      for (const alias of entry.aliases) {
        reserve(matchKey(alias.alias), entry);
      }
    }

    // Release the old aliases first so one atomic request can reassign them.
    for (const { before, replaceAliases, vocab } of work) {
      if (before && replaceAliases) this.#db.remove('alias', { vocab, target_id: before.id });
    }
    return work.map(({ vocab, fields, entry, before, replaceAliases, replaceConversions }) => {
      if (before && !replaceAliases && !replaceConversions &&
          Object.entries(fields).every(([key, value]) => key === 'updated_at' || before.row[key] === value)) {
        return describe(before);
      }
      const row = before ? this.#db.update(vocab, before.id, fields) : this.#db.add(vocab, fields);
      const id = numberField(row, 'id');
      if (replaceAliases) {
        for (const alias of entry.aliases) {
          this.#db.add('alias', {
            vocab, alias: alias.alias, alias_key: matchKey(alias.alias), target_id: id, input_factor: alias.input_factor ?? null,
          });
        }
      }
      if (vocab === 'metric' && replaceConversions) {
        if (before) this.#db.remove('metric_conversion', { metric_id: id });
        for (const rule of entry.conversions) this.#db.add('metric_conversion', { metric_id: id, ...rule });
      }
      const after = { ...entry, id, row };
      log(vocab, id, before ? describe(before, true) : null, describe(after, true));
      return describe(after);
    });
  }
}
