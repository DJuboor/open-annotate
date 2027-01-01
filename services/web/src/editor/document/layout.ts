/** Pages below each other, seen from the one that is worked on. */

import { isShape } from "../canvas/board";
import { formOf } from "../canvas/draw";
import type { Shape, ShapeData } from "../canvas/geometry";
import { type Bounds, clamp } from "../canvas/geometry";
import type { Label, Labels, ShapeKind } from "../types";
import { inLines } from "./words";

type Size = readonly [number, number];
const GAP = 14; // points between two pages

/** Where each page starts, in points from the top of the document, and where the last ends. */
export function stack(sizes: readonly Size[]): number[] {
  const tops = [0];
  for (const [, height] of sizes) tops.push(tops.at(-1)! + height + GAP);
  return tops;
}

/** The page at a height of the document. */
export function pageAt(tops: readonly number[], y: number): number {
  let low = 0;
  let high = tops.length - 2;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (tops[middle]! <= y) low = middle;
    else high = middle - 1;
  }
  return clamp(low, 0, tops.length - 2);
}

/** How far another page is from this one, in points. Pages stand on a common middle line. */
export function offset(
  sizes: readonly Size[],
  tops: readonly number[],
  from: number,
  to: number,
): Size {
  return [(sizes[from]![0] - sizes[to]![0]) / 2, tops[to]! - tops[from]!];
}

/** All pages, in the coordinates of one of them. */
export function extentOf(sizes: readonly Size[], tops: readonly number[], page: number): Bounds {
  const widest = Math.max(...sizes.map(([w]) => w));
  const [width] = sizes[page]!;
  return {
    x0: (width - widest) / 2,
    y0: -tops[page]!,
    x1: (width + widest) / 2,
    y1: tops.at(-1)! - GAP - tops[page]!,
  };
}

export const pageOf = (label: Label): number => (label.data as { page?: number | null }).page ?? 0;

export const boundsOf = (label: Label): Bounds | null =>
  isShape(label.kind)
    ? formOf({ kind: label.kind as ShapeKind, data: label.data as ShapeData } as Shape).bounds
    : null;

/**
 * The labels on pages, from the first page to the last and on each in reading order.
 *
 * @param placeOf Where a label is, when pages are turned.
 * @param chains What is read after each other, as somebody said. It stays together on its page,
 *   from where the first of it is. Everything else goes by its place.
 */
export function ordered(
  labels: Labels,
  placeOf = boundsOf,
  chains: readonly string[][] = [],
): Label[] {
  const pages = new Map<number, Label[]>();
  for (const label of labels.values()) {
    if (!isShape(label.kind)) continue;
    const page = pageOf(label);
    const others = pages.get(page);
    if (others) others.push(label);
    else pages.set(page, [label]);
  }
  const links = new Map(chains.flatMap((chain) => chain.map((id, at) => [id, { chain, at }])));
  const asRead = (onPage: Label[]) => {
    const begins = new Map<unknown, number>();
    const places = onPage.map((label, place) => {
      const { chain, at } = links.get(label.id) ?? { chain: label, at: 0 };
      if (!begins.has(chain)) begins.set(chain, place);
      return { label, begin: begins.get(chain)!, at };
    });
    return places.sort((a, b) => a.begin - b.begin || a.at - b.at).map(({ label }) => label);
  };
  return [...pages.keys()]
    .sort((a, b) => a - b)
    .flatMap((page) => asRead(inLines(pages.get(page)!, (l) => placeOf(l)!).flat()));
}
