import { expect, it } from "vitest";
import { compute, filtered, marginOf, sectionsOf, type Task, windowOf } from "./filters";

const RATE = 256;
const NONE = { high: null, low: null, notch: null };
const wave = (hz: number, seconds: number, rate = RATE) =>
  Float64Array.from({ length: seconds * rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
const loudest = (x: ArrayLike<number>) => Math.max(...Array.from(x).map(Math.abs));
const task = (values: Float64Array, more: Partial<Task>): Task => ({
  ...{ id: 1, rate: RATE, filters: NONE, shows: "line", band: [0.5, 4] },
  ...{ sources: [{ values: Float32Array.from(values), weight: 1 }], from: 0 },
  ...{ count: values.length, ...more },
});

it("keeps a wave where it is, takes out what is beyond the limits, and the hum", () => {
  const filters = { high: 0.3, low: 35, notch: 50 };
  const [slow, middle, fast] = [wave(0.02, 60), wave(10, 60), wave(50, 60)];
  const x = middle.map((v, i) => v + 100 + 5 * slow[i]! + fast[i]!);
  filtered(x, filters, RATE);
  const inside = x.subarray(10 * RATE, 50 * RATE);
  const off = inside.map((v, i) => v - middle[i + 10 * RATE]!);
  expect(loudest(off)).toBeLessThan(0.02);
});

it("gives the same for a piece with what is around it as for the whole recording", () => {
  let seed = 7;
  const noise = Float64Array.from({ length: 120 * RATE }, () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 1073741823 - 1;
  });
  const filters = { high: 0.3, low: 35, notch: 60 };
  const whole = noise.slice();
  filtered(whole, filters, RATE);
  const margin = marginOf(filters, "line", RATE);
  const [from, count] = [50 * RATE, 8192];
  const piece = compute(
    task(noise.subarray(from - margin, from + count + margin), { filters, from: margin, count }),
  );
  const off = piece.values.map((v, i) => v - whole[from + i]!);
  expect(loudest(off)).toBeLessThan(1e-3);
  // The coarser levels have the lowest and the highest of the filtered samples.
  const some = [...piece.values.subarray(64, 128)];
  expect([...piece.pairs[1]!.subarray(2, 4)]).toEqual([Math.min(...some), Math.max(...some)]);
});

it("leaves out what is missing, and a limit that the rate does not reach", () => {
  const x = wave(5, 20);
  x.fill(Number.NaN, 1000, 1100);
  filtered(x, { high: 1, low: null, notch: null }, RATE);
  expect(x.findIndex(Number.isNaN)).toBe(1000);
  expect(x.filter(Number.isNaN)).toHaveLength(100);
  expect(sectionsOf({ high: null, low: 150, notch: 60 }, 100)).toEqual([]);
});

it("says how strong a band is, how fast a signal changes, and which frequency is there", () => {
  const two = wave(2, 64).map((v) => 10 * v);
  const delta = compute(task(two, { shows: "power" })).values;
  expect(delta[8]).toBeCloseTo(50, 1); // the mean square of a wave 10 high
  expect(delta[0]).toBeNaN(); // half of its window is before the recording
  const beta = compute(task(two, { shows: "power", band: [16, 30] })).values;
  expect(beta[8]).toBeLessThan(0.01);
  const ramp = Float64Array.from({ length: 1000 }, (_, i) => i / RATE);
  expect(compute(task(ramp, { shows: "change" })).values[500]).toBeCloseTo(1);
  const { values } = compute(task(wave(10, 64), { shows: "spectrogram", band: [0.5, 30] }));
  const rows = values.length / ((64 * RATE) / windowOf(RATE).hop);
  const column = values.subarray(8 * rows, 9 * rows);
  const highest = column.indexOf(Math.max(...column));
  expect((highest + 2) * (RATE / windowOf(RATE).size)).toBeCloseTo(10, 0);
});
