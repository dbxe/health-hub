import type { Catalog } from './catalog.ts';
import { textField, type Row } from './db.ts';
import { nutrientInputs, Refusal, storedSupplementBody } from './input.ts';
import { compensatedSum, CompensatedSum } from './sum.ts';
import { conversion, toCanonical } from './units.ts';

type Part = { byBasis: Map<string, number>; incomplete: boolean };
export type Nutrients = Map<number, Part>;
export const nutrientLimit = 100;

export function finiteAmount(value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Refusal('Nutrient or food amount is outside the supported numeric range');
  return value;
}

export function enteredNutrients(
  catalog: Catalog, raw: unknown, defaultBasis: string, useAliasFactor: boolean,
) {
  const entries = [];
  const used = new Set<number>();
  for (const [name, input] of Object.entries(nutrientInputs.parse(raw))) {
    const { entry, factor } = catalog.need(name, 'metric');
    if (entry.row.category !== 'nutrient' || entry.row.value_type !== 'number') {
      throw new Refusal(`Use a numeric nutrient metric for ${name}`);
    }
    if (!useAliasFactor && factor !== undefined) {
      throw new Refusal(`Alias ${name} carries an input factor. Use the metric key ${entry.key} in this correction.`);
    }
    if (used.has(entry.id)) throw new Refusal(`Nutrient ${entry.key} was supplied more than once`);
    used.add(entry.id);
    const amount = finiteAmount(toCanonical(input.value, input.unit,
      textField(entry.row, 'unit'), entry.conversions, { factor, summed: entry.row.daily_reducer === 'sum' }));
    entries.push({
      metric_id: entry.id, amount, basis: input.basis ?? defaultBasis,
      reported_value: factor === undefined ? input.reported_value ?? String(input.value) : null,
      reported_unit: factor === undefined ? input.unit ?? null : null,
    });
  }
  return entries;
}

export function addPart(vector: Nutrients, metric: number, basis: string, amount: number): void {
  const part = vector.get(metric) ?? { byBasis: new Map<string, number>(), incomplete: false };
  part.byBasis.set(basis, finiteAmount((part.byBasis.get(basis) ?? 0) + amount));
  vector.set(metric, part);
}

export function scaleNutrients(vector: Nutrients, scale: number): Nutrients {
  return new Map(Array.from(vector, ([metric, part]) => [metric, {
    byBasis: new Map(Array.from(part.byBasis, ([basis, amount]) => [basis, finiteAmount(amount * scale)])),
    incomplete: part.incomplete,
  }]));
}

export function combineNutrients(vectors: Nutrients[]): Nutrients {
  const combined = new Map<number, { byBasis: Map<string, CompensatedSum>; incomplete: boolean; count: number }>();
  for (const vector of vectors) {
    for (const [metric, part] of vector) {
      const total = combined.get(metric) ?? { byBasis: new Map<string, CompensatedSum>(), incomplete: false, count: 0 };
      for (const [basis, amount] of part.byBasis) {
        const sum = total.byBasis.get(basis) ?? new CompensatedSum();
        sum.add(amount);
        total.byBasis.set(basis, sum);
      }
      total.incomplete ||= part.incomplete;
      total.count++;
      combined.set(metric, total);
    }
  }
  return new Map(Array.from(combined, ([metric, part]) => [metric, {
    byBasis: new Map(Array.from(part.byBasis, ([basis, amount]) => [basis, finiteAmount(amount.value)])),
    incomplete: part.incomplete || part.count !== vectors.length,
  }]));
}

export function nutrientAmount(part: Part): number {
  return finiteAmount(compensatedSum(part.byBasis.values()));
}

export function readSupplement(row: Row) {
  return storedSupplementBody.parse(JSON.parse(textField(row, 'body')));
}

export function addStanding(food: Nutrients, standing: Nutrients): Nutrients {
  if (standing.size === 0) return food;
  const combined = new Map(food);
  for (const [metric, supplement] of standing) {
    const knownFood = food.get(metric);
    const byBasis = new Map(knownFood?.byBasis);
    for (const [basis, amount] of supplement.byBasis) {
      byBasis.set(basis, finiteAmount((byBasis.get(basis) ?? 0) + amount));
    }
    combined.set(metric, { byBasis, incomplete: knownFood?.incomplete ?? true });
  }
  return combined;
}

export function nutrientDisplay(entry: ReturnType<Catalog['get']>, amounts: readonly number[]) {
  const unit = textField(entry.row, 'unit');
  const display = entry.row.display_unit;
  if (typeof display === 'string') {
    const { factor, offset } = conversion(display, unit, entry.conversions);
    if (amounts.every(amount => Number.isFinite((amount - offset) / factor) && Number.isFinite(amount / factor))) {
      return { unit: display, factor, offset };
    }
  }
  return { unit, factor: 1, offset: 0 };
}

export function showNutrients(catalog: Catalog, vector: Nutrients, totals = false, limit = nutrientLimit, standing?: Nutrients) {
  const entries = Array.from(vector, ([id, part]) => ({
    entry: catalog.get('metric', id), part,
    total: nutrientAmount(part),
  }))
    .sort((a, b) => a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0);
  const nutrients = Object.fromEntries(entries.slice(0, limit).map(({ entry, part, total }) => {
    const supplementPart = standing?.get(entry.id);
    const { unit, factor, offset } = nutrientDisplay(entry, [total]);
    const displayed = (total - offset) / factor;
    return [entry.key, {
      unit,
      amount: displayed,
      // On an affine scale, distinct basis parts are contributions on that scale. The origin shift belongs to the total.
      by_basis: Object.fromEntries(Array.from(part.byBasis, ([basis, amount]) => [
        basis, part.byBasis.size === 1 ? displayed : amount / factor,
      ])),
      ...(supplementPart ? { supplements: nutrientAmount(supplementPart) / factor } : {}),
      ...(totals ? { complete: !part.incomplete } : { incomplete: part.incomplete }),
    }];
  }));
  return { nutrients, nutrients_truncated: entries.length > limit };
}
