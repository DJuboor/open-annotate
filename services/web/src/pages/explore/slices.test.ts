import { expect, test } from "vitest";
import { bitsOf, countBits, listBits } from "@/map/bits";
import { colorOf } from "./colors";
import type { Layer } from "./data";
import {
  allGroups,
  amountsTo,
  countRegions,
  countValues,
  everything,
  firstOf,
  groupsOf,
  highestFirst,
  inSlices,
  NOTHING,
  namesOf,
  oddOnes,
  sharedValues,
  withoutValues,
  withValues,
} from "./slices";

const layer = (codes: number[], names: string[]): Layer => ({
  by: "answer:kind",
  name: "Kind",
  codes: Uint8Array.from(codes),
  values: names.map((name) => ({ value: name, name, color: null, count: 0, differ: null })),
  low: null,
  high: null,
  also: names.map(() => null),
});
const KIND = layer([1, 0, 255, 1, 0, 1, 0, 0, 1, 0], ["River", "Beach"]);

test("a set of all points has no bit too many", () => {
  expect(countBits(everything(10))).toBe(10);
  expect(countBits(everything(16))).toBe(16);
});

test("values are counted and found, also within a part of the map", () => {
  expect(countValues(KIND, null)).toEqual([5, 4]);
  const part = bitsOf(10, [0, 1, 2, 3]);
  expect(countValues(KIND, part)).toEqual([1, 2]);
  expect([...listBits(withValues(KIND, new Set([1]), part))]).toEqual([0, 3]);
});

// Points 0 to 3 are of the set, and 1 to 4 show a beach. The set is rarer, so 1 to 3 have its color.
const TAGS: Layer = {
  ...layer([1, 1, 1, 1, 0, 255], ["beach", "set"]),
  name: "Tag",
  also: [bitsOf(6, [1, 2, 3]), null],
};

test("what all of some points have", () => {
  expect(sharedValues(TAGS, bitsOf(6, [0, 1]))).toEqual(["set"]);
  expect(sharedValues(TAGS, bitsOf(6, [2, 3]))).toEqual(["beach", "set"]);
  expect(sharedValues(TAGS, bitsOf(6, [4, 5]))).toEqual([]);
});

test("what has two tags counts for both, and is found and shown under both", () => {
  expect(countValues(TAGS, null)).toEqual([4, 4]);
  expect(countValues(TAGS, bitsOf(6, [0, 1, 4]))).toEqual([2, 2]);
  expect([...listBits(withValues(TAGS, new Set([0]), null))]).toEqual([1, 2, 3, 4]);
  const { order, slices } = inSlices(TAGS, new Uint16Array(6), null);
  expect([...order]).toEqual([1, 2, 3, 4, 0, 1, 2, 3, 5]);
  expect(slices.map(({ code, from }) => [code, from])).toEqual([
    [0, 0],
    [1, 4],
    [NOTHING, 8],
  ]);
});

test("without a tag that all have, its points get the color of their next one", () => {
  const rest = withoutValues(TAGS, ["set"]);
  expect([...rest.codes]).toEqual([NOTHING, 0, 0, 0, 0, NOTHING]);
  expect(countValues(rest, null)).toEqual([4, 0]);
});

test("a map names only regions with points in sight", () => {
  const regions = ["Galaxy", "Beach", null].map((name) => ({ name, x: 0, y: 0 }));
  const shown = bitsOf(5, [1, 2, 4]);
  const names = namesOf(regions, Uint16Array.from([0, 1, 1, 0, 2]), shown);
  expect(names).toEqual([{ text: "Beach", x: 0, y: 0, size: 2 }]);
});

test("a region counts its points in sight, and points of no region count nowhere", () => {
  const regionOf = Uint16Array.from([0, 2, 65535, 0, 1]);
  expect(countRegions(3, regionOf, everything(5))).toEqual([2, 1, 1]);
  expect(countRegions(3, regionOf, bitsOf(5, [1, 2, 3]))).toEqual([1, 0, 1]);
});

test("the highest number comes first, and equal ones stay in order", () => {
  const numbers = Uint8Array.from([3, 255, 0, 3, 200]);
  expect([...highestFirst(numbers, null)]).toEqual([1, 4, 0, 3, 2]);
  expect([...highestFirst(numbers, bitsOf(5, [0, 2, 4]))]).toEqual([4, 0, 2]);
  expect([...listBits(firstOf(5, highestFirst(numbers, null), 2))]).toEqual([1, 4]);
});

test("a wall has one slice for each value, with what is alike next to each other", () => {
  const regionOf = Uint16Array.from([5, 1, 0, 2, 0, 5, 1, 0, 2, 9]);
  const { order, slices } = inSlices(KIND, regionOf, null);
  expect([...order]).toEqual([4, 7, 1, 6, 9, 3, 8, 0, 5, 2]);
  expect(slices).toEqual([
    { code: 0, from: 0, to: 5 },
    { code: 1, from: 5, to: 9 },
    { code: 255, from: 9, to: 10 },
  ]);
});

test("a wall by an amount goes from high to low and ends with what has none", () => {
  const sure = { ...layer([10, 255, 254, 0], []), low: 0, high: 1 };
  const { order, slices } = inSlices(sure, new Uint16Array(4), null);
  expect([...order]).toEqual([2, 0, 3, 1]);
  expect(slices).toHaveLength(1);
  const turned = inSlices(sure, new Uint16Array(4), null, true);
  expect([...turned.order]).toEqual([3, 0, 2, 1]);
});

test("every step of the slider is another number, for a few as for a million", () => {
  for (const total of [1, 2, 24, 1050, 1_000_000]) {
    const amounts = amountsTo(total);
    expect(amounts.every((n, i) => i === 0 || n > amounts[i - 1]!)).toBe(true);
    expect([amounts[0], amounts.at(-1)]).toEqual([1, total]);
    expect(amounts.length).toBeLessThan(1100);
  }
  expect(amountsTo(1050).slice(23, 40)).toEqual(Array.from({ length: 17 }, (_, i) => 24 + i));
});

test("a group is shown with its most typical points, also in a project without its examples", () => {
  const regions = [
    { name: "Harbor", examples: [9, 1] },
    { name: null, examples: [3, 2] },
    { name: "Harbor", examples: [5] },
    { name: "Beach", examples: [8] },
  ];
  const regionOf = Uint16Array.from([0, 0, 1, 1, 1, 2, 2, 2, 3, 0, 1]);
  const within = bitsOf(11, [1, 2, 3, 4, 6, 7, 9, 10]);
  expect(groupsOf(regions, regionOf, within)).toEqual([
    { id: 1, name: null, size: 4, typical: [3, 2, 4, 10] },
    { id: 0, name: "Harbor", size: 2, typical: [9, 1] },
    { id: 2, name: "Harbor", size: 2, typical: [6, 7] },
  ]);
});

test("a small set has nothing that is like nothing else, and a large one a few", () => {
  expect([12, 50, 1050, 12_500, 1_000_000].map(oddOnes)).toEqual([0, 5, 12, 125, 400]);
});

/** Given 42 voices, of which the server names 40 and adds up two: each of the 42 is there by name. */
test("a map of many groups has all of them, and no two of the first 40 look the same", () => {
  const regions = Array.from({ length: 42 }, (_, i) => ({ name: `Voice ${i + 1}`, count: 1 }));
  const named = regions.slice(0, 40).map(({ name, count }, i) => ({ value: `${i}`, name, count }));
  const other = { value: null, name: "Other", count: 2 };
  const given = { by: "region", name: "Group", values: [...named, other] } as unknown as Layer;
  const all = allGroups(given, regions, Uint16Array.of(0, 41, 65535));
  expect([...all.codes]).toEqual([0, 41, NOTHING]);
  expect(all.values.at(-1)!.name).toBe("Voice 42");
  for (const dark of [false, true]) {
    const colors = named.map((_, i) => colorOf(all, i, dark));
    expect(new Set(colors).size).toBe(40);
  }
});
