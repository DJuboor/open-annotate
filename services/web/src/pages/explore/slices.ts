/** Parts of a map: which points have a value, how many of them, and in which order to show them. */
import { and, type Bits, bitsOf, countBits, has, listBits, or } from "@/map/bits";
import type { Layer } from "./data";

export const NOTHING = 255;

/** All points of a map. */
export function everything(count: number): Bits {
  const bits = bitsOf(count).fill(255);
  if (count % 8) bits[bits.length - 1] = (1 << (count % 8)) - 1;
  return bits;
}

/** The points for which something is true. */
export function where(count: number, test: (n: number) => boolean): Bits {
  const bits = bitsOf(count);
  for (let n = 0; n < count; n++) if (test(n)) bits[n >> 3]! |= 1 << (n & 7);
  return bits;
}

/** The points that have one of these values. */
export function withValues(
  { codes, also }: Layer,
  values: ReadonlySet<number>,
  within: Bits | null,
): Bits {
  const colored = where(codes.length, (n) => values.has(codes[n]!));
  const bits = also.reduce<Bits>(
    (all, some, i) => (some && values.has(i) ? or(all, some) : all),
    colored,
  );
  return within ? and(bits, within) : bits;
}

/** How many of the points have each value. */
export function countValues(layer: Layer, within: Bits | null): number[] {
  const counts = layer.also.map((bits) =>
    bits ? countBits(within ? and(bits, within) : bits) : 0,
  );
  layer.codes.forEach((code, n) => {
    if (code < counts.length && (!within || has(within, n))) counts[code]! += 1;
  });
  return counts;
}

/** The values that all of these points have. */
export function sharedValues(layer: Layer, area: Bits): string[] {
  const total = countBits(area);
  return countValues(layer, area).flatMap((n, i) => (n === total && layer.values[i]!.value) || []);
}

/**
 * A layer without some of its values, because all that is shown has them. Their points get the
 * color of the rarest other value that they have, which is the last one.
 */
export function withoutValues(layer: Layer, names: readonly string[]): Layer {
  const leaves = layer.values.map(({ value }) => value !== null && names.includes(value));
  const also = layer.also.map((bits, i) => (bits && !leaves[i] ? bits.slice() : null));
  const codes = layer.codes.map((code, n) => {
    if (!leaves[code]) return code;
    const next = also.findLastIndex((bits) => bits && has(bits, n));
    if (next < 0) return NOTHING;
    also[next]![n >> 3]! ^= 1 << (n & 7);
    return next;
  });
  return { ...layer, codes, also, others: `No other ${layer.name.toLowerCase()}` };
}

/** How many of the points each region has. */
export function countRegions(regions: number, regionOf: Uint16Array, within: Bits): number[] {
  const counts = Array<number>(regions).fill(0);
  regionOf.forEach((region, n) => {
    if (region < regions && has(within, n)) counts[region]! += 1;
  });
  return counts;
}

/** The names on a map. One stands for the points in sight: there is none where nothing is left. */
export function namesOf(
  regions: readonly { name: string | null; x: number; y: number }[],
  regionOf: Uint16Array,
  within: Bits,
) {
  const counts = countRegions(regions.length, regionOf, within);
  return regions.flatMap(({ name, x, y }, i) =>
    name && counts[i] ? [{ text: name, x, y, size: counts[i] }] : [],
  );
}

/**
 * The colors of the groups with all of them. The server names the 40 largest and adds up the others,
 * which would leave most of a map with the voices of 200 people gray.
 */
export function allGroups(
  layer: Layer,
  regions: readonly { name: string | null; count: number }[],
  regionOf: Uint16Array,
): Layer {
  const isWhole = layer.values.every(({ value }) => value !== null);
  if (layer.by !== "region" || isWhole) return layer;
  const codes = Uint8Array.from(regionOf, (region) => Math.min(region, NOTHING));
  const values = regions.slice(0, NOTHING).map(({ name, count }, i) => ({
    ...{ value: `${i}`, name: name ?? `Group ${i + 1}`, count },
    ...{ color: null, differ: null, also: null },
  }));
  return { ...layer, codes, values };
}

/** What lies together on a map. */
export interface Group {
  /** Its position in the regions of the map. */
  id: number;
  name: string | null;
  size: number;
  /** A few points, the most typical first. */
  typical: number[];
}

export const TYPICAL = 4;

/** The groups that have points in a set, the largest first. */
export function groupsOf(
  regions: readonly { name: string | null; examples: number[] }[],
  regionOf: Uint16Array,
  within: Bits,
): Group[] {
  const sizes = countRegions(regions.length, regionOf, within);
  const some = regions.map((): number[] => []);
  regionOf.forEach((region, n) => {
    if (region < some.length && some[region]!.length < TYPICAL && has(within, n))
      some[region]!.push(n);
  });
  return regions
    .map(({ name, examples }, id) => {
      const typical = examples.filter((n) => has(within, n));
      return {
        id,
        name,
        size: sizes[id]!,
        // A project may have only a few of a group, and none of its examples.
        typical: [...new Set([...typical, ...some[id]!])].slice(0, TYPICAL),
      };
    })
    .filter((group) => group.size > 0)
    .sort((a, b) => b.size - a.size);
}

/** How many are worth a look because nothing else is like them. Of a few, everybody sees that. */
export const oddOnes = (total: number): number =>
  total < 20 ? 0 : Math.round(Math.min(total / 10, Math.max(12, Math.min(400, total / 100))));

/** Points in the order of a number from 0 to 255, the highest first. Equal ones keep their order. */
export function highestFirst(numbers: Bits, within: Bits | null): Uint32Array {
  const start = new Uint32Array(257);
  for (let n = 0; n < numbers.length; n++)
    if (!within || has(within, n)) start[256 - numbers[n]!]! += 1;
  let before = 0;
  for (let i = 0; i < start.length; i++) {
    before += start[i]!;
    start[i] = before;
  }
  const order = new Uint32Array(start[256]!);
  for (let n = 0; n < numbers.length; n++) {
    if (within && !has(within, n)) continue;
    const slot = 255 - numbers[n]!;
    order[start[slot]!] = n;
    start[slot]! += 1;
  }
  return order;
}

/** A run of points with something in common. */
export interface Slice {
  /** The position of its value in the layer, or NOTHING. */
  code: number;
  from: number;
  to: number;
}

/**
 * The points as a wall shows them: one value after the other, and within each those that are alike
 * next to each other. What has several values is in the part of each. An amount has no parts and goes
 * from high to low, or the other way.
 */
export function inSlices(
  layer: Layer | undefined,
  regionOf: Uint16Array,
  within: Bits | null,
  lowestFirst = false,
): { order: Uint32Array; slices: Slice[] } {
  if (layer && !layer.values.length) {
    // Those without an amount come last, not first.
    const known = layer.codes.map((code) =>
      code === NOTHING ? 0 : lowestFirst ? NOTHING - code : code + 1,
    );
    const order = highestFirst(known, within);
    return { order, slices: [{ code: NOTHING, from: 0, to: order.length }] };
  }
  // A value and a point in one number, as there may be a million of them.
  const size = regionOf.length;
  const codeOf = (place: number) => Math.floor(place / size);
  const places: number[] = [];
  const put = (code: number, n: number) => {
    if (!within || has(within, n)) places.push(code * size + n);
  };
  for (let n = 0; n < size; n++) put(layer?.codes[n] ?? NOTHING, n);
  layer?.also.forEach((bits, code) => {
    if (bits) for (const n of listBits(bits)) put(code, n);
  });
  places.sort(
    (a, b) => codeOf(a) - codeOf(b) || regionOf[a % size]! - regionOf[b % size]! || a - b,
  );
  const slices: Slice[] = [];
  places.forEach((place, i) => {
    const code = codeOf(place);
    if (slices.at(-1)?.code !== code) slices.push({ code, from: i, to: i });
    slices.at(-1)!.to = i + 1;
  });
  return { order: Uint32Array.from(places, (place) => place % size), slices };
}

/** Numbers to choose from up to a total: each one up to a hundred, and then ever larger steps. */
export function amountsTo(total: number): number[] {
  const amounts: number[] = [];
  for (let n = 1; n < total; n = Math.max(n + 1, Math.round(n * 1.01))) amounts.push(n);
  return [...amounts, total];
}

/** The group of those like no other, beside the regions of a map. */
export const ODD = -1;

/** The points that are least like the others, the oddest first. */
export const oddest = (oddness: Bits, shown: Bits, total: number): Uint32Array =>
  highestFirst(oddness, shown).subarray(0, oddOnes(total));

/** The best so many of an order as a set. */
export const firstOf = (count: number, order: Uint32Array, most: number): Bits =>
  bitsOf(count, order.subarray(0, most));
