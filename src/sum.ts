export class CompensatedSum {
  #value = 0;
  #roundoff = 0;

  add(value: number): void {
    // Kahan summation carries each addition's rounding error into the next one.
    const adjusted = value - this.#roundoff;
    const total = this.#value + adjusted;
    this.#roundoff = (total - this.#value) - adjusted;
    this.#value = total;
  }

  get value(): number {
    return this.#value;
  }
}

export function compensatedSum(values: Iterable<number>): number {
  const sum = new CompensatedSum();
  for (const value of values) sum.add(value);
  return sum.value;
}
