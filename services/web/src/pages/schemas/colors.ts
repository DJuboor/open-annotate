/** Colors for classes that people can tell apart, also with red-green color blindness. */

type Vec = readonly [number, number, number];
type Matrix = readonly [Vec, Vec, Vec];

const times = (m: Matrix, [x, y, z]: Vec): Vec =>
  m.map(([a, b, c]) => a * x + b * y + c * z) as unknown as Vec;

// Normal sight, protanopia and deuteranopia, from Machado, Oliveira and Fernandes (2009).
const SIGHTS: Matrix[] = [
  [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
];
const TO_CONES: Matrix = [
  [0.41222147, 0.53633254, 0.05144599],
  [0.2119035, 0.6806995, 0.10739696],
  [0.08830246, 0.28171884, 0.6299787],
];
const TO_LAB: Matrix = [
  [0.21045426, 0.79361779, -0.00407205],
  [1.9779985, -2.42859221, 0.45059371],
  [0.02590404, 0.78277177, -0.80867577],
];

const seenAs = new Map<string, Vec[]>();

/** A color in OKLab, once for every kind of sight. */
function seen(color: string): Vec[] {
  const known = seenAs.get(color);
  if (known) return known;
  const linear = [1, 3, 5].map((i) => {
    const v = Number.parseInt(color.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as unknown as Vec;
  const views = SIGHTS.map((sight) => {
    const rgb = times(sight, linear).map((v) => Math.min(1, Math.max(0, v))) as unknown as Vec;
    return times(TO_LAB, times(TO_CONES, rgb).map(Math.cbrt) as unknown as Vec);
  });
  seenAs.set(color, views);
  return views;
}

/** How different two colors look, once for every kind of sight. */
function differences(a: string, b: string): number[] {
  const [x, y] = [seen(a), seen(b)];
  return x.map((p, i) => Math.hypot(...p.map((v, k) => v - y[i]![k]!)));
}

/** How different two colors look to the person who sees the least difference. Below 0.07 is too little. */
export const difference = (a: string, b: string): number => Math.min(...differences(a, b));
export const TOO_CLOSE = 0.07;

const isColor = (color: string | null | undefined): color is string =>
  /^#[0-9a-f]{6}$/i.test(color ?? "");

function hex(hue: number, saturation: number, light: number): string {
  const k = (n: number) => (n + hue / 30) % 12;
  const a = saturation * Math.min(light, 1 - light);
  return `#${[0, 8, 4]
    .map((n) => light - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))
    .map((v) =>
      Math.round(v * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`.toUpperCase();
}

// The colors of Okabe and Ito come first. They were made for this, and people know them.
export const FIRST = ["#0072B2", "#E69F00", "#009E73", "#D55E00", "#56B4E9", "#CC79A7", "#F0E442"];
const wheel = (lights: number[], step: number): string[] =>
  lights.flatMap((light) =>
    [0.55, 0.95].flatMap((saturation) =>
      Array.from({ length: 360 / step }, (_, i) => hex(i * step, saturation, light)),
    ),
  );
/** Bright enough for dark pictures and dark enough for white paper. */
const POOL = [...FIRST, ...wheel([0.36, 0.48, 0.6, 0.72, 0.82], 15)];
/** Those between them, for when all of them are in use. */
const MORE = wheel([0.42, 0.54, 0.66, 0.77], 7.5);

/**
 * How well two colors tell classes apart. What most people see counts most: chosen for the least
 * difference alone, twenty colors have five blues, and nobody can tell those apart quickly.
 */
function distance(a: string, b: string): number {
  const [most, ...others] = differences(a, b) as [number, ...number[]];
  return Math.min(most, 1.8 * Math.min(...others));
}

/**
 * New colors that differ as much as possible from those in use and from each other. The server
 * chooses the same ones for classes from files and scripts, in colors.py.
 */
export function nextColors(used: (string | null | undefined)[], count: number): string[] {
  const taken = used.filter(isColor).map((c) => c.toUpperCase());
  const found: string[] = [];
  const from = (pool: string[]) =>
    pool.map((c) => Math.min(9, ...[...taken, ...found].map((t) => distance(c, t))));
  let pool = POOL;
  let nearest = from(pool);
  for (let n = 0; n < count; n++) {
    if (Math.max(...nearest) === 0) {
      // Every color of the pool is in use.
      if (pool === POOL) [pool, nearest] = [MORE, from(MORE)];
      if (Math.max(...nearest) === 0) nearest.fill(9);
    }
    let best = pool === POOL ? FIRST.findIndex((_, i) => nearest[i]! > 0.1) : -1;
    if (best < 0) best = nearest.indexOf(Math.max(...nearest));
    const color = pool[best]!;
    found.push(color);
    for (const [i, c] of pool.entries()) nearest[i] = Math.min(nearest[i]!, distance(c, color));
  }
  return found;
}

/** The one that is hardest to tell from a color, when it is too close. */
export function lookalike<T extends { color: string }>(color: string, others: T[]): T | null {
  if (!isColor(color)) return null;
  let closest: T | null = null;
  let least = TOO_CLOSE;
  for (const other of others) {
    const d = isColor(other.color) ? difference(color, other.color) : 9;
    if (d < least) [closest, least] = [other, d];
  }
  return closest;
}
