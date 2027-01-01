/** The colors of the points, for whatever a map is colored by. */
import type { Layer } from "./data";

/** A point without a label, like a lamp that is off, and one that is about to be done. */
const off = (dark: boolean) => (dark ? "oklch(0.4 0.028 214)" : "oklch(0.8 0.018 212)");
const half = (dark: boolean) => (dark ? "oklch(0.6 0.075 200)" : "oklch(0.68 0.075 203)");

/** Values that mean the same everywhere in the app have the color they have there. */
const KNOWN: Record<string, Record<string, (dark: boolean) => string>> = {
  state: {
    todo: off,
    review: half,
    done: () => "var(--accent)",
    skipped: (dark) => (dark ? "oklch(0.31 0.015 214)" : "oklch(0.88 0.008 212)"),
  },
  agreement: {
    agree: () => "var(--accent)",
    differ: () => "var(--need)",
    settled: half,
    one: () => "var(--map-point)",
    none: off,
  },
};

/**
 * For names without a color. They tell apart, and none is the aqua or the pink of the app. A layer
 * has up to 40 values, such as the voices of 40 people, and no two of them have the same color.
 */
const HUES = [250, 70, 145, 305, 32, 112, 278, 52];
const TURNS = {
  light: [
    [0.56, 0.16],
    [0.72, 0.13],
    [0.42, 0.12],
    [0.62, 0.07],
    [0.32, 0.08],
  ],
  dark: [
    [0.75, 0.14],
    [0.6, 0.13],
    [0.88, 0.09],
    [0.7, 0.06],
    [0.48, 0.1],
  ],
};

function ownColor(i: number, dark: boolean): string {
  const turns = TURNS[dark ? "dark" : "light"];
  const [light, chroma] = turns[Math.floor(i / HUES.length) % turns.length]!;
  return `oklch(${light} ${chroma} ${HUES[i % HUES.length]})`;
}

/**
 * The color of a label on the map. People choose these for their photos, where a dark green shows
 * well, and on a dark map it would vanish. The hue stays, so that it is still known.
 */
const onMap = (color: string, dark: boolean): string =>
  dark ? `color-mix(in oklab, ${color} 70%, white)` : `color-mix(in oklab, ${color} 84%, black)`;

/** The color of an amount from 0 to 1: the more, the further it stands out from the ground. */
export function amountColor(share: number, dark: boolean): string {
  const from = dark ? [0.36, 0.03, 60] : [0.87, 0.03, 90];
  const to = dark ? [0.92, 0.15, 95] : [0.44, 0.14, 45];
  const at = (i: number) => (from[i]! + (to[i]! - from[i]!) * share).toFixed(3);
  return `oklch(${at(0)} ${at(1)} ${at(2)})`;
}

/** The color of one value of a layer. */
export function colorOf(
  layer: Pick<Layer, "by" | "values" | "colors">,
  i: number,
  dark: boolean,
): string {
  const value = layer.values[i]!;
  if (value.color) return onMap(value.color, dark);
  if (value.value === null) return off(dark); // all the others together
  const by = layer.by.startsWith("project:") ? "state" : layer.by;
  return KNOWN[by]?.[value.value]?.(dark) ?? ownColor(layer.colors?.[i] ?? i, dark);
}

/** A color for each of the 256 codes. */
export function paletteOf(layer: Layer | undefined, dark: boolean): string[] {
  if (!layer) return Array.from({ length: 256 }, () => "var(--map-point)");
  const isAmount = !layer.values.length;
  return Array.from({ length: 256 }, (_, code) => {
    if (code === 255) return off(dark);
    if (isAmount) return amountColor(code / 254, dark);
    return code < layer.values.length ? colorOf(layer, code, dark) : off(dark);
  });
}

/** For a search: what fits stands out, and most of the map stays in the dark. */
export const glow = (dark: boolean): string[] =>
  Array.from({ length: 256 }, (_, code) => amountColor((code / 255) ** 2.6, dark));
