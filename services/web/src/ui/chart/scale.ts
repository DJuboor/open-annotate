/** Numbers for axes: round ticks, positions on a line, and days to label. */

/** Round numbers from 0 to at least max, such as 0, 50, 100, 150. */
export function niceTicks(max: number, about = 4, whole = false): number[] {
  if (!(max > 0)) return [0, 1];
  const rough = max / about;
  const power = 10 ** Math.floor(Math.log10(rough));
  const nice = power * ([1, 2, 2.5, 5, 10].find((n) => n * power >= rough) ?? 10);
  const step = whole ? Math.ceil(nice) : nice; // there is no half task
  const steps = Math.ceil(max / step - 1e-9);
  // Multiplying keeps 0.3 from becoming 0.30000000000000004.
  return Array.from({ length: steps + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

/** Round numbers inside a range that does not start at zero. */
export function ticksBetween([low, high]: [number, number], about = 5): number[] {
  if (!(high > low)) return [low];
  const step = (niceTicks(high - low, about)[1] ?? 1) || 1;
  const first = Math.ceil(low / step - 1e-9);
  const last = Math.floor(high / step + 1e-9);
  return Array.from({ length: last - first + 1 }, (_, i) =>
    Number(((first + i) * step).toPrecision(12)),
  );
}

/** Positions of values between two ends, in pixels. */
export function linear([low, high]: [number, number], [from, to]: [number, number]) {
  const size = high - low || 1;
  return (value: number): number => from + ((value - low) / size) * (to - from);
}

/** Which of n evenly spaced things to name, so that about `fit` names have room. */
export function everyNth(n: number, fit: number): number[] {
  if (n <= 0) return [];
  const step = Math.max(1, Math.ceil(n / Math.max(1, fit)));
  // Counted from the end, because the last day is the one people look for.
  const found: number[] = [];
  for (let i = n - 1; i >= 0; i -= step) found.unshift(i);
  return found;
}

/** Names below an axis that do not touch each other. The last one always stays. */
export function withRoom<T extends { at: number; name: string }>(
  ticks: T[],
  x: (value: number) => number,
): T[] {
  let next = Number.POSITIVE_INFINITY;
  const kept = ticks.toReversed().filter((t) => {
    const half = t.name.length * 3.2 + 5;
    if (x(t.at) + half > next) return false;
    next = x(t.at) - half;
    return true;
  });
  return kept.toReversed();
}

/** The index of the value that is closest to a number, in a list that goes up. */
export function nearest(values: number[], wanted: number): number {
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle]! < wanted) low = middle + 1;
    else high = middle;
  }
  const before = values[low - 1];
  return before !== undefined && wanted - before < values[low]! - wanted ? low - 1 : low;
}
