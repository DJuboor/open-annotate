/**
 * Pages that somebody turned, because they were scanned upside down or on their side. The browser
 * remembers it. Labels are stored as if nobody had, so all of them turn with the page.
 */
import { type Bounds, centerOf, type Point, round, type ShapeData } from "../canvas/geometry";
import type { Word } from "./words";

type Size = readonly [number, number];
/** How many quarters each page is turned clockwise. The others are as in the file. */
export type Turns = Readonly<Record<number, number>>;

const keyOf = (itemId: string) => `oa-turned-${itemId}`;
export const readTurns = (itemId: string): Turns =>
  JSON.parse(localStorage.getItem(keyOf(itemId)) ?? "{}") as Turns;
export function keepTurns(itemId: string, turns: Turns): void {
  const turned = Object.entries(turns).filter(([, quarters]) => quarters);
  if (turned.length)
    localStorage.setItem(keyOf(itemId), JSON.stringify(Object.fromEntries(turned)));
  else localStorage.removeItem(keyOf(itemId));
}

/** Where a point of a page of this height is after a quarter clockwise. */
export const turnPoint = ([x, y]: Point, height: number): Point => [round(round(height) - y), x];

export const turnBounds = ({ x0, y0, x1, y1 }: Bounds, height: number): Bounds => {
  const [right, top] = turnPoint([x0, y0], height);
  const [left, bottom] = turnPoint([x1, y1], height);
  return { x0: left, y0: top, x1: right, y1: bottom };
};

/** Words after some quarters clockwise, on a page that has this size before them. */
export function turnWords(words: Word[], [width, height]: Size, quarters: number): Word[] {
  if (!quarters) return words;
  const next = words.map((word) => ({
    ...word,
    box: turnBounds(word.box, height),
    turn: (word.turn + 1) % 4,
  }));
  return turnWords(next, [height, width], quarters - 1);
}

/** The same shape after some quarters clockwise, in the same way. */
export function turnShape(data: ShapeData, [width, height]: Size, quarters: number): ShapeData {
  if (!quarters) return data;
  const all = (points: Point[]) => points.map((p) => turnPoint(p, height));
  let next: ShapeData = data;
  if ("rings" in data) next = { ...data, rings: (data.rings as Point[][]).map(all) };
  else if ("points" in data) next = { ...data, points: all(data.points as Point[]) } as ShapeData;
  else if ("w" in data && (data.r || "cells" in data)) {
    // The rows of a table stay its rows, so it cannot just change its width and height.
    const [x, y] = turnPoint(centerOf(data), height);
    next = { ...data, x: x - data.w / 2, y: y - data.h / 2, r: ((data.r ?? 0) + 90) % 360 };
  } else if ("w" in data) {
    const [x, y] = turnPoint([data.x, data.y + data.h], height);
    next = { ...data, x, y, w: data.h, h: data.w };
  }
  return turnShape(next, [height, width], quarters - 1);
}
