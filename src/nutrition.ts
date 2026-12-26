import { Catalog } from './catalog.ts';
import type { Writer } from './core.ts';
import { numberField, textField, type Row, type ServiceDatabase } from './db.ts';
import {
  canonical, Refusal, targetBody, type AmendInput, type FindFoodsInput, type FoodBackfill, type FoodInput, type LogIntakeInput,
  type MealLine, type NewMeal,
} from './input.ts';
import {
  addPart, addStanding, combineNutrients, enteredNutrients, finiteAmount, nutrientAmount, nutrientDisplay, readSupplement,
  scaleNutrients, showNutrients, type Nutrients,
} from './nutrients.ts';
import { CompensatedSum } from './sum.ts';
import { boundRoundoff, conversion, convertibleUnits, exceedsBound } from './units.ts';
import { matchKey } from './vocabulary.ts';

const listLimit = 100;
type IntakePatch = NonNullable<Extract<AmendInput['changes'][number], { type: 'intake' }>['set']>;
type Recipe = { food: Row; vector: Nutrients };
type Line = { fields: Row; vector: Nutrients };
type ImportedWrite = { before: Row | undefined; payload: { source_key?: string } };
type LoggedSnapshot = { nutrients: unknown; grams?: number };
type NutrientPart = NonNullable<ReturnType<Nutrients['get']>>;
type BackfillTotal = {
  before?: CompensatedSum; after?: CompensatedSum; added: number; replaced: number; removed: number;
  basis_changed: number; gaps_changed: number; days: Set<string>; beforeComplete: number; afterComplete: number;
};

class FoodUnitRefusal extends Refusal {}

function sameAmount(before: number | undefined, after: number | undefined): boolean {
  return before !== undefined && after !== undefined &&
    Math.abs(before - after) <= boundRoundoff(Math.max(before, after));
}

function sameBasis(before: NutrientPart, after: NutrientPart): boolean {
  return before.byBasis.size === after.byBasis.size &&
    [...after.byBasis].every(([basis, amount]) => sameAmount(before.byBasis.get(basis), amount));
}

function samePart(before: NutrientPart | undefined, after: NutrientPart | undefined): boolean {
  return before !== undefined && after !== undefined &&
    before.incomplete === after.incomplete && sameBasis(before, after);
}

function accumulateBackfill(
  total: BackfillTotal, day: string, before: NutrientPart | undefined, after: NutrientPart | undefined,
): void {
  const sameAmounts = before !== undefined && after !== undefined && sameBasis(before, after);
  const oldAmount = before && nutrientAmount(before);
  const newAmount = sameAmounts ? oldAmount : after && nutrientAmount(after);
  if (before && oldAmount !== undefined) {
    (total.before ??= new CompensatedSum()).add(oldAmount);
    if (!before.incomplete) total.beforeComplete++;
  }
  if (after && newAmount !== undefined) {
    (total.after ??= new CompensatedSum()).add(newAmount);
    if (!after.incomplete) total.afterComplete++;
  }
  if (!before) total.added++;
  else if (!after) total.removed++;
  else {
    const changedGap = before.incomplete !== after.incomplete;
    if (changedGap) total.gaps_changed++;
    if (!sameAmount(oldAmount, newAmount)) total.replaced++;
    else if (!changedGap && !sameAmounts) total.basis_changed++;
    if (!changedGap && sameAmounts) return;
  }
  total.days.add(day);
}

function id(row: Row): number {
  return numberField(row, 'id');
}

function named(value: string, field: string): string {
  const key = matchKey(value);
  if (!key) throw new Refusal(`Provide a nonblank ${field}`);
  return key;
}

export function mealSlotKey(value: string): string {
  return named(value, 'meal slot');
}

function capped<T>(rows: T[]) {
  return { count: rows.length, items: rows.slice(0, listLimit), truncated: rows.length > listLimit };
}

function byId(a: Row, b: Row): number {
  return id(a) - id(b);
}

function vectors(rows: Row[]): Nutrients {
  const vector: Nutrients = new Map();
  for (const row of rows) addPart(vector, numberField(row, 'metric_id'), textField(row, 'basis'), numberField(row, 'amount'));
  return vector;
}

export function slotIn(attributes: unknown): string | undefined {
  if (attributes && typeof attributes === 'object' && 'slot' in attributes && typeof attributes.slot === 'string') {
    return attributes.slot;
  }
}

export class Nutrition {
  readonly db: ServiceDatabase;
  readonly catalog: Catalog;
  readonly #foods = new Map<number, Recipe>();

  constructor(db: ServiceDatabase, catalog: Catalog) {
    this.db = db;
    this.catalog = catalog;
  }

  meal(id: number): Row {
    const meal = this.db.find('live_event', { id, kind_id: this.catalog.need('meal', 'event_kind').entry.id });
    if (!meal) throw new Refusal(`No live meal with id ${id}`);
    return meal;
  }

  food(id: number): Row {
    const row = this.db.find('food', { id });
    if (!row) throw new Refusal(`No food with id ${id}`);
    return row;
  }

  #unitRefusal(food: Row, message: string): FoodUnitRefusal {
    const servings = capped(this.db.rows('food_serving', { food_id: id(food) }).map(row => textField(row, 'name')).sort());
    const units = capped(food.kind === 'recipe'
      ? [typeof food.yield_grams === 'number' ? 'g' : null, typeof food.yield_servings === 'number' ? 'serving' : null]
        .filter(unit => unit !== null)
      : convertibleUnits(textField(food, 'per_unit')));
    const choices = (list: ReturnType<typeof capped<string>>) =>
      (list.items.map(unit => JSON.stringify(unit)).join(', ') || 'none') + (list.truncated ? ' (truncated)' : '');
    return new FoodUnitRefusal(`${message}. Named servings: ${choices(servings)}. Convertible units: ${choices(units)}.`, { servings, units });
  }

  #scaled(food: Row, amount: number, unit: string) {
    const unitKey = named(unit, 'unit');
    if (food.kind === 'recipe') {
      if (unit !== 'g' && unit !== 'serving') throw this.#unitRefusal(food, 'A recipe is logged in g or serving');
      const size = unit === 'g' ? food.yield_grams : food.yield_servings;
      if (typeof size !== 'number') throw this.#unitRefusal(food, `Recipe ${food.name} has no yield for ${unit}`);
      const scale = finiteAmount(amount / size);
      return { scale, grams: typeof food.yield_grams === 'number' ? finiteAmount(food.yield_grams * scale) : null };
    }
    const per = textField(food, 'per_unit');
    const serving = this.db.find('food_serving', { food_id: id(food), name_key: unitKey });
    let size: number;
    try {
      size = serving ? numberField(serving, 'amount') : conversion(unit, per).factor;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      throw this.#unitRefusal(food, error.message);
    }
    const quantity = finiteAmount(amount * size);
    return { scale: finiteAmount(quantity / numberField(food, 'per_amount')), grams: per === 'g' ? quantity : null };
  }

  #definition(foodId: number, active = new Set<number>()): Recipe {
    const cached = this.#foods.get(foodId);
    if (cached) return cached;
    if (active.has(foodId)) throw new Refusal(`Recipe cycle includes food ${foodId}`);
    active.add(foodId);
    const food = this.food(foodId);
    const vector = food.kind === 'item' ? vectors(this.db.rows('food_nutrient', { food_id: foodId })) :
      combineNutrients(this.db.rows('recipe_ingredient', { recipe_id: foodId }).map(ingredient => {
        const child = this.#definition(numberField(ingredient, 'food_id'), active);
        const { scale } = this.#scaled(child.food, numberField(ingredient, 'amount'), textField(ingredient, 'unit'));
        return scaleNutrients(child.vector, scale);
      }));
    active.delete(foodId);
    const definition = { food, vector };
    this.#foods.set(foodId, definition);
    return definition;
  }

  clearCatalogue(): void {
    this.#foods.clear();
  }

  validateFoods(ids: number[]): void {
    for (const id of this.db.dependentRecipes(ids)) showNutrients(this.catalog, this.#definition(id).vector);
  }

  frozen(intakeId: number): Nutrients {
    const vector = vectors(this.db.rows('intake_nutrient', { intake_id: intakeId }));
    for (const row of this.db.rows('intake_nutrient_gap', { intake_id: intakeId })) {
      const known = vector.get(numberField(row, 'metric_id'));
      if (known) known.incomplete = true;
    }
    return vector;
  }

  foodSnapshot(row: Row) {
    const foodId = id(row);
    return { ...row,
      aliases: this.db.rows('food_alias', { food_id: foodId }).map(alias => textField(alias, 'alias')),
      servings: this.db.rows('food_serving', { food_id: foodId }).map(({ name, amount }) => ({ name, amount })),
      ingredients: this.db.rows('recipe_ingredient', { recipe_id: foodId })
        .sort((a, b) => numberField(a, 'position') - numberField(b, 'position'))
        .map(({ food_id, amount, unit }) => ({ food_id, amount, unit })),
      reported: this.db.rows('food_nutrient', { food_id: foodId })
        .map(entry => ({ metric_id: numberField(entry, 'metric_id'), amount: numberField(entry, 'amount'),
          basis: textField(entry, 'basis'), reported_value: entry.reported_value ?? null,
          reported_unit: entry.reported_unit ?? null })),
    };
  }

  intakeSnapshot(row: Row) {
    return { ...row, nutrients: this.db.rows('intake_nutrient', { intake_id: id(row) }),
      gaps: this.db.rows('intake_nutrient_gap', { intake_id: id(row) }) };
  }

  provenance(row: Row) {
    return {
      source: this.db.find('source', { id: row.source_id ?? null })?.key ?? null,
      updated_by_source: this.db.find('source', { id: row.updated_by ?? null })?.key ?? null,
    };
  }

  showFood(row: Row) {
    const { _order, content_hash, ...fields } = row;
    const { aliases, servings, ingredients, reported } = this.foodSnapshot(fields);
    const reports = capped(reported);
    const projected = reports.items.map(entry => {
      const metric = this.catalog.get('metric', numberField(entry, 'metric_id'));
      return { ...entry, metric: metric.key, unit: metric.row.unit };
    });
    const { vector } = this.#definition(id(row));
    return { ...fields, ...this.provenance(row),
      per: row.kind === 'item' ? { amount: row.per_amount, unit: row.per_unit } : null,
      yield: row.kind === 'recipe' ? { grams: row.yield_grams, servings: row.yield_servings } : null,
      aliases: capped(aliases), servings: capped(servings), ingredients: capped(ingredients),
      reported: { ...reports, items: projected },
      ...showNutrients(this.catalog, vector),
    };
  }

  showIntake(row: Row) {
    const { _order, meal_day, day, content_hash, ...fields } = row;
    const parent = this.db.find('event', { id: row.meal_event_id ?? null });
    return { ...fields, ...this.provenance(row),
      day: day ?? meal_day ?? parent?.day ?? null, start_utc: parent?.start_utc ?? null,
      end_utc: parent?.end_utc ?? null, start_offset_min: parent?.start_offset_min ?? null,
      end_offset_min: parent?.end_offset_min ?? null, tz_assumed: parent?.tz_assumed ?? null,
      time_precision: parent?.time_precision ?? null, ...showNutrients(this.catalog, this.frozen(id(row))) };
  }

  #combined(rows: Row[]) {
    return combineNutrients(rows.toSorted(byId).map(row => this.frozen(id(row))));
  }

  #daily(day: string) {
    const rows = this.db.rows('live_intake', { day });
    const food = this.#combined(rows);
    const standing: Nutrients = new Map();
    if (rows.length > 0) {
      for (const row of this.db.supplementItems(day, day)) {
        for (const [key, nutrient] of Object.entries(readSupplement(row).nutrients ?? {})) {
          const { entry } = this.catalog.need(key, 'metric');
          addPart(standing, entry.id, nutrient.basis, nutrient.value);
        }
      }
    }
    return { vector: addStanding(food, standing), standing };
  }

  day(day: string, limit?: number) {
    const { vector, standing } = this.#daily(day);
    return { day, ...showNutrients(this.catalog, vector, true, limit, standing) };
  }

  dayProgress(day: string) {
    const { vector, standing } = this.#daily(day);
    const active = this.db.nutrientTargets(day, listLimit + 1);
    const targets = active.slice(0, listLimit).map(row => {
      const target = targetBody.parse(JSON.parse(textField(row, 'body')));
      const part = vector.get(numberField(row, 'metric_id'));
      const amount = part ? nutrientAmount(part) : null;
      let status = 'unknown';
      if (amount !== null) {
        const below = target.min !== undefined && exceedsBound(target.min, amount);
        if (!part?.incomplete) {
          if (below) status = 'below';
          else if (target.max !== undefined && exceedsBound(amount, target.max)) status = 'above';
          else status = 'within';
        } else if (target.min !== undefined && target.max === undefined && !below) {
          status = 'within';
        }
      }
      return { target_id: id(row), ...target, amount, status };
    });
    return { day, ...showNutrients(this.catalog, vector, true, undefined, standing),
      targets, targets_truncated: active.length > listLimit };
  }

  mealTotals(mealId: number) {
    return showNutrients(this.catalog, this.#combined(this.db.rows('live_intake', { meal_event_id: mealId })), true);
  }

  find(input: FindFoodsInput, today?: string) {
    const limit = input.limit ?? 20;
    const slot = input.slot === undefined ? null : mealSlotKey(input.slot);
    const mode = input.mode ?? 'search';
    if (mode === 'usual') {
      if (!today) throw new Error('Usual meals require a logical day');
      const from = new Date(Date.parse(`${today}T00:00:00Z`) - 59 * 86_400_000).toISOString().slice(0, 10);
      const rows = this.db.mealUsage(this.catalog.need('meal', 'event_kind').entry.id, from, today, slot,
        input.include_archived ?? false);
      const meals = Map.groupBy(rows, row => numberField(row, 'meal_event_id'));
      const groups = new Map<string, { rows: Row[]; count: number }>();
      for (const lines of meals.values()) {
        const key = canonical(Array.from(new Set(lines.map(row =>
          row.food_id === null ? `name:${matchKey(textField(row, 'food_name'))}` : `food:${row.food_id}`))).sort());
        const existing = groups.get(key);
        if (existing) existing.count++;
        else groups.set(key, { rows: lines, count: 1 });
      }
      const repeated = Array.from(groups.values()).filter(group => group.count > 1).sort((a, b) => b.count - a.count);
      return { mode, meals: repeated.slice(0, limit).flatMap(({ rows, count }) => {
        const first = rows[0];
        return first ? [{ meal_id: first.meal_event_id, day: first.day, slot: first.slot,
          count, items: { count: rows.length, items: rows.slice(0, listLimit).map(row => this.showIntake(row)),
            truncated: rows.length > listLimit } }] : [];
      }), truncated: repeated.length > limit };
    }
    if (mode !== 'search') {
      const { foods, adHoc } = this.db.foodUsage(mode, slot, input.include_archived ?? false, limit + 1);
      return { mode, foods: foods.slice(0, limit).map(row => ({ ...this.showFood(this.food(id(row))), uses: row.uses })),
        ad_hoc: adHoc.slice(0, limit).map(row => ({ ...this.showIntake(row), intake_id: id(row) })),
        truncated: foods.length > limit, ad_hoc_truncated: adHoc.length > limit };
    }
    const available = this.db.rows('food', input.include_archived ? {} : { archived_at: null });
    const aliases = Map.groupBy(this.db.rows('food_alias'), row => numberField(row, 'food_id'));
    const queries = input.queries ?? [''];
    return { mode, queries: queries.map(query => {
      const key = query === '' ? '' : named(query, 'food query');
      const matches = available.flatMap(row => {
        const name = textField(row, 'name_key');
        const alternate = (aliases.get(id(row)) ?? []).map(alias => textField(alias, 'alias_key'));
        if (typeof row.brand === 'string') alternate.push(matchKey(`${row.brand} ${row.name}`), matchKey(row.brand));
        const rank = name === key ? 0 : alternate.includes(key) ? 1 :
          [name, ...alternate].some(term => term.startsWith(key)) ? 2 :
          [name, ...alternate].some(term => term.includes(key)) ? 3 : Infinity;
        return Number.isFinite(rank) ? [{ row, rank }] : [];
      }).sort((a, b) => a.rank - b.rank ||
        textField(a.row, 'name_key').localeCompare(textField(b.row, 'name_key'), 'en') || byId(a.row, b.row));
      return { query, foods: matches.slice(0, limit).map(({ row }) => this.showFood(row)), truncated: matches.length > limit };
    }), truncated: false };
  }

  #linked(foodId: number, amount: number, unit: string): Line {
    return this.#freeze(this.#definition(foodId), amount, unit);
  }

  #freeze({ food, vector }: Recipe, amount: number, unit: string): Line {
    const { scale, grams } = this.#scaled(food, amount, unit);
    return { fields: { food_id: id(food), food_name: food.name ?? null, amount, unit, grams, basis: food.basis ?? null },
      vector: scaleNutrients(vector, scale) };
  }

  #copy(row: Row, scale: number): Line {
    const amount = typeof row.amount === 'number' ? finiteAmount(row.amount * scale) : null;
    const { food_id, food_name, unit, basis, note } = row;
    if (typeof food_id === 'number') {
      if (amount === null || typeof unit !== 'string') throw new Refusal(`Intake ${id(row)} has no quantity to re-log`);
      const linked = this.#linked(food_id, amount, unit);
      return { ...linked, fields: { ...linked.fields, note: note ?? null } };
    }
    return { fields: { food_id: null, food_name: food_name ?? null, amount, unit: unit ?? null,
      grams: typeof row.grams === 'number' ? finiteAmount(row.grams * scale) : null, basis: basis ?? null, note: note ?? null },
      vector: scaleNutrients(this.frozen(id(row)), scale) };
  }

  #putVector(intakeId: number, vector: Nutrients, selectedOnly = false): void {
    const key = { intake_id: intakeId };
    const matches = selectedOnly ? Array.from(vector.keys(), metric_id => ({ ...key, metric_id })) : [key];
    for (const match of matches) {
      this.db.remove('intake_nutrient', match);
      this.db.remove('intake_nutrient_gap', match);
    }
    for (const [metric_id, { byBasis, incomplete }] of vector) {
      for (const [basis, amount] of byBasis) this.db.add('intake_nutrient', { ...key, metric_id, basis, amount });
      if (incomplete) this.db.add('intake_nutrient_gap', { ...key, metric_id });
    }
  }

  save(writer: Writer, input: FoodInput, imported?: ImportedWrite): Row {
    const before = imported ? imported.before : input.id === undefined ? undefined : this.food(input.id);
    if (!before && !imported) {
      const existing = writer.reentry('food', input);
      if (existing) return existing;
    }
    if (before && !imported && input.source_key !== undefined && input.source_key !== before.source_key) {
      throw new Refusal('A saved food cannot change its source key');
    }
    const item = input.kind === 'item' ? input : undefined;
    const recipe = input.kind === 'recipe' ? input : undefined;
    const aliases = (input.aliases ?? []).map(alias => ({ alias, alias_key: named(alias, 'food alias') }));
    const servings = (item?.servings ?? []).map(serving => ({ ...serving, name_key: named(serving.name, 'serving name') }));
    if (new Set(aliases.map(alias => alias.alias_key)).size !== aliases.length) throw new Refusal('Duplicate food alias');
    if (new Set(servings.map(serving => serving.name_key)).size !== servings.length) throw new Refusal('Duplicate serving name');
    const entries = item ? enteredNutrients(this.catalog, item.nutrients, input.basis, true) : [];
    for (const ingredient of recipe?.ingredients ?? []) this.food(ingredient.food_id);
    this.#foods.clear();
    return writer.store('food', {
      ...(!before || imported ? writer.provenance(imported?.payload ?? input) : {}),
      kind: input.kind, name: input.name, name_key: named(input.name, 'food name'),
      brand: input.brand ?? null, note: input.note ?? null, basis: input.basis,
      per_amount: item?.per.amount ?? null, per_unit: item?.per.unit ?? null,
      yield_grams: recipe?.yield.grams ?? null, yield_servings: recipe?.yield.servings ?? null,
    }, before, undefined, saved => {
      const foodId = id(saved);
      const key = { food_id: foodId };
      this.db.remove('food_alias', key);
      this.db.remove('food_serving', key);
      this.db.remove('food_nutrient', key);
      this.db.remove('recipe_ingredient', { recipe_id: foodId });
      for (const alias of aliases) this.db.add('food_alias', { ...key, ...alias });
      for (const serving of servings) this.db.add('food_serving', { ...key, ...serving });
      for (const entry of entries) this.db.add('food_nutrient', { ...key, ...entry });
      for (const [position, ingredient] of (recipe?.ingredients ?? []).entries()) {
        this.db.add('recipe_ingredient', { recipe_id: foodId, position, ...ingredient });
      }
    });
  }

  mealHeader(writer: Writer, input: Omit<NewMeal, 'items' | 'slot'> & { slot?: string }, fallback?: string, sourceKey?: string) {
    const slot = input.slot ?? fallback;
    if (!slot) throw new Refusal('Provide a meal slot because the source meal has none');
    return writer.eventFields({
      kind: 'meal', start: input.day ?? input.at ?? '', time_precision: input.day ? 'day' : 'exact',
      tz: input.tz, basis: sourceKey === undefined ? 'self_report' : 'imported',
      attributes: { slot: mealSlotKey(slot) }, note: input.note, source_key: sourceKey,
    });
  }

  #line(writer: Writer, input: MealLine, snapshot?: LoggedSnapshot): Line {
    if ('food_id' in input) {
      const { food_id, amount, unit } = input;
      if (!snapshot) return this.#linked(food_id, amount, unit);
      const food = this.food(food_id);
      named(unit, 'intake unit');
      const grams = snapshot.grams ?? (unit === 'g' ? amount : null);
      return { fields: { food_id, food_name: food.name ?? null, amount, unit, grams, basis: 'imported' },
        vector: vectors(enteredNutrients(this.catalog, snapshot.nutrients, 'imported', true)) };
    }
    if ('from_intake_id' in input) {
      const from = this.db.find('live_intake', { id: input.from_intake_id });
      if (!from) throw new Refusal(`No live intake with id ${input.from_intake_id}`);
      return this.#copy(from, input.scale ?? 1);
    }
    if (input.save_as_food) {
      const { amount, unit } = input;
      if (amount === undefined || (unit !== 'g' && unit !== 'ml' && unit !== 'serving')) {
        throw new Refusal('Saving an ad-hoc line as a food requires amount and unit g, ml or serving');
      }
      const food = this.save(writer, { kind: 'item', name: input.name, basis: input.basis,
        per: { amount, unit }, nutrients: input.nutrients });
      return this.#linked(id(food), amount, unit);
    }
    named(input.name, 'intake name');
    const { amount, unit, name, basis } = input;
    if (unit !== undefined) named(unit, 'intake unit');
    const vector = vectors(enteredNutrients(this.catalog, input.nutrients, basis, true));
    return { fields: { food_id: null, food_name: name, amount: amount ?? null, unit: unit ?? null,
      grams: unit === 'g' ? amount ?? null : null, basis }, vector };
  }

  #storeLine(writer: Writer, mealId: number, line: Line, provenance: Row = {}, before?: Row) {
    return writer.storeImported('intake', { note: null, ...line.fields, ...provenance, meal_event_id: mealId }, before,
      saved => this.#putVector(id(saved), line.vector));
  }

  storeLine(writer: Writer, mealId: number, input: MealLine, imported?: ImportedWrite & { snapshot?: LoggedSnapshot }): Row {
    if (!imported) {
      const existing = writer.reentry('intake', input, mealId);
      if (existing) return existing;
    }
    return this.#storeLine(writer, mealId, this.#line(writer, input, imported?.snapshot),
      writer.provenance(imported?.payload ?? input), imported?.before);
  }

  patchIntake(writer: Writer, before: Row, input: IntakePatch) {
    if (before.deleted_at !== null) throw new Refusal('Restore the deleted record before editing it');
    const { food_id, amount, unit, nutrients, meal_id, note } = input;
    const refreeze = food_id !== undefined || amount !== undefined || unit !== undefined;
    if (refreeze && nutrients !== undefined) throw new Refusal('Supply either a food quantity change or a replacement nutrient set');
    const fields: Row = {};
    if (meal_id !== undefined) fields.meal_event_id = id(this.meal(meal_id));
    if (note !== undefined) fields.note = note;
    let vector: Nutrients | undefined;
    if (refreeze) {
      const nextFood = food_id ?? before.food_id;
      const nextAmount = amount ?? before.amount;
      const nextUnit = unit ?? before.unit;
      if (typeof nextFood !== 'number' || typeof nextAmount !== 'number' || typeof nextUnit !== 'string') {
        throw new Refusal('Re-freezing an intake needs a food id, amount and unit');
      }
      const linked = this.#linked(nextFood, nextAmount, nextUnit);
      Object.assign(fields, linked.fields);
      vector = linked.vector;
    }
    if (nutrients !== undefined) vector = vectors(enteredNutrients(this.catalog, nutrients, textField(before, 'basis'), false));
    return writer.store('intake', fields, before, undefined, vector === undefined
      ? undefined : saved => this.#putVector(id(saved), vector));
  }

  #backfillTotals(totals: Map<number, BackfillTotal>, lines: number) {
    const entries = Array.from(totals, ([metric, total]) => ({ entry: this.catalog.get('metric', metric), total }))
      .sort((a, b) => a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0);
    return Object.fromEntries(entries.slice(0, listLimit).map(({ entry, total }) => {
      const { added, replaced, removed, basis_changed, gaps_changed, days } = total;
      const before = total.before ? finiteAmount(total.before.value) : null;
      const after = total.after ? finiteAmount(total.after.value) : null;
      const { unit, factor, offset } = nutrientDisplay(entry, [before, after].filter(amount => amount !== null));
      return [entry.key, { unit,
        before: before === null ? null : (before - offset) / factor,
        after: after === null ? null : (after - offset) / factor,
        added, replaced, removed, basis_changed, gaps_changed, days: days.size,
        ...(before !== null && total.beforeComplete < lines ? { before_incomplete: true } : {}),
        ...(after !== null && total.afterComplete < lines ? { after_incomplete: true } : {}),
      }];
    }));
  }

  backfill(writer: Writer, source: Row, input: FoodBackfill) {
    const sourceId = id(source);
    const replacement = 'replace_with_food_id' in input ? input.replace_with_food_id : null;
    if (replacement === sourceId) throw new Refusal('Backfill replacement needs a different food id');
    const definition = this.#definition(replacement ?? sourceId);
    const selected: Nutrients = new Map();
    const names: string[] = [];
    if ('nutrients' in input) {
      for (const name of input.nutrients) {
        const { entry } = this.catalog.need(name, 'metric');
        const part = definition.vector.get(entry.id);
        if (!part) throw new Refusal(`Food ${sourceId} has no value for ${entry.key}`);
        if (selected.has(entry.id)) throw new Refusal(`Nutrient ${entry.key} was supplied more than once`);
        names.push(entry.key);
        selected.set(entry.id, part);
      }
    }
    const selectedOnly = replacement === null;
    const current = selectedOnly ? { ...definition, vector: selected } : definition;
    const { food } = current;
    const perGrams = food.kind === 'recipe' ? food.yield_grams : food.per_unit === 'g' ? food.per_amount : null;
    const from_day = input.from_day ?? null;
    const to_day = input.to_day ?? null;
    const nameKeys = new Set([textField(source, 'name_key'),
      ...this.db.rows('food_alias', { food_id: sourceId }).map(row => textField(row, 'alias_key'))]);
    const changedIds: number[] = [];
    const changedDays = new Set<string>();
    const totals = new Map<number, BackfillTotal>();
    const skippedUnits = new Map<string | null, number>();
    let unchanged = 0;
    let noAmount = 0;

    for (const candidate of this.db.foodIntakeCandidates(sourceId, from_day, to_day)) {
      if (candidate.food_id === null && !nameKeys.has(matchKey(textField(candidate, 'food_name')))) continue;
      const { amount, unit } = candidate;
      const grams = selectedOnly ? candidate.grams : null;
      if (typeof grams !== 'number' && typeof amount !== 'number') {
        noAmount++;
        continue;
      }
      let line: Line | undefined;
      if (typeof grams === 'number') {
        if (typeof perGrams === 'number') {
          line = { fields: {}, vector: scaleNutrients(selected, finiteAmount(grams / perGrams)) };
        }
      } else if (typeof amount === 'number' && typeof unit === 'string' && matchKey(unit)) {
        try {
          line = this.#freeze(current, amount, unit);
        } catch (error) {
          if (!(error instanceof FoodUnitRefusal)) throw error;
        }
      }
      if (!line) {
        const key = typeof unit === 'string' ? unit : null;
        skippedUnits.set(key, (skippedUnits.get(key) ?? 0) + 1);
        continue;
      }

      const intakeId = id(candidate);
      const day = textField(candidate, 'day');
      const before = this.frozen(intakeId);
      const after = line.vector;
      const metrics = selectedOnly ? [...after.keys()] : [...new Set([...before.keys(), ...after.keys()])];
      if (selectedOnly && metrics.every(metric => samePart(before.get(metric), after.get(metric)))) {
        unchanged++;
        continue;
      }
      for (const metric of metrics) {
        const total = totals.get(metric) ?? { added: 0, replaced: 0, removed: 0, basis_changed: 0,
          gaps_changed: 0, days: new Set(), beforeComplete: 0, afterComplete: 0 };
        accumulateBackfill(total, day, before.get(metric), after.get(metric));
        totals.set(metric, total);
      }
      const { day: _day, ...stored } = candidate;
      writer.store('intake', selectedOnly ? {} : line.fields, stored, 'update',
        () => this.#putVector(intakeId, after, selectedOnly));
      changedIds.push(intakeId);
      changedDays.add(day);
    }

    const days = [...changedDays].sort();
    const ids = capped(changedIds);
    const units = Array.from(skippedUnits, ([unit, lines]) => ({ unit, lines }));
    return {
      ...(replacement === null ? { nutrients: names } : { replace_with_food_id: replacement }), from_day, to_day,
      changed: ids.count, unchanged, days: days.length, first_day: days[0] ?? null, last_day: days.at(-1) ?? null,
      ids: ids.items, ids_truncated: ids.truncated, totals: this.#backfillTotals(totals, ids.count), totals_truncated: totals.size > listLimit,
      skipped: { no_amount: noAmount, units: units.slice(0, 20), units_truncated: units.length > 20 },
    };
  }

  logMeals(writer: Writer, input: LogIntakeInput) {
    const written: { meal: Row; items: Row[] }[] = [];
    const warnings: { code: string; id: number; other_id: number }[] = [];
    let count = 0;
    for (const change of input.meals) {
      const copy = 'copy_from_meal_id' in change ? this.meal(change.copy_from_meal_id) : undefined;
      const lines = copy ? this.db.rows('live_intake', { meal_event_id: id(copy) }).sort(byId) : [];
      const items = 'items' in change ? change.items : [];
      count += 1 + lines.length + items.length + items.filter(item => 'save_as_food' in item && item.save_as_food).length;
      if (count > 200) throw new Refusal('At most 200 meals, intakes and new foods may be written together');
      if (copy && lines.length === 0) throw new Refusal(`Meal ${id(copy)} has no live intakes to copy`);
      const meal = 'meal_id' in change ? this.meal(change.meal_id) : writer.store('event', this.mealHeader(writer, {
        ...change, note: 'note' in change ? change.note : typeof copy?.note === 'string' ? copy.note : undefined,
      }, typeof copy?.attributes === 'string' ? slotIn(JSON.parse(copy.attributes)) : undefined));
      if (!('meal_id' in change)) {
        const instant = Date.parse(textField(meal, 'start_utc'));
        const nearby = this.db.nearbyEvent(numberField(meal, 'kind_id'),
          new Date(instant - 120_000).toISOString(), new Date(instant + 120_000).toISOString(), id(meal));
        if (nearby) warnings.push({ code: 'possible_duplicate', id: id(meal), other_id: id(nearby) });
      }
      const didWrite = 'copy_from_meal_id' in change
        ? lines.map(line => this.#storeLine(writer, id(meal), this.#copy(line, change.scale ?? 1)))
        : items.map(item => this.storeLine(writer, id(meal), item));
      written.push({ meal, items: didWrite });
    }
    const days = Array.from(new Set(written.map(({ meal }) => textField(meal, 'day'))));
    return {
      meals: written.map(({ meal, items }) => {
        const day = textField(meal, 'day');
        return { meal_id: id(meal), day, items: items.map(row => this.showIntake(row)),
          ...this.mealTotals(id(meal)), truncated: false };
      }),
      days: days.map(day => this.dayProgress(day)).slice(0, listLimit),
      warnings: warnings.slice(0, listLimit), warnings_truncated: warnings.length > listLimit,
      days_truncated: days.length > listLimit, truncated: false, dry_run: input.dry_run ?? false,
    };
  }
}
