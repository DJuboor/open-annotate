import { expect, it } from "vitest";
import { readRuled } from "./ruled";

const names = "save restore transform constructPath stroke closeStroke fill eoFill fillStroke";
const more = "eoFillStroke closeFillStroke closeEOFillStroke beginGroup endGroup";
const OPS = Object.fromEntries(`${names} ${more}`.split(" ").map((name, i) => [name, i + 1]));
/** A page of 200 by 100 points, of which PDF counts y from below. */
const read = (...commands: [string, ...unknown[]][]) =>
  readRuled(
    {
      fnArray: commands.map(([name]) => OPS[name]!),
      argsArray: commands.map(([, ...args]) => args),
    },
    OPS,
    [1, 0, 0, -1, 0, 100],
  );
const path = (how: string, ...points: number[]) =>
  ["constructPath", OPS[how], [new Float32Array(points)], null] as [string, ...unknown[]];

it("finds lines that are drawn, and those that are thin rectangles", () => {
  const line = path("stroke", 0, 10, 50, 1, 110, 50);
  const bar = path("fill", 0, 10, 20, 1, 110, 20, 1, 110, 21, 1, 10, 21, 4);
  expect(read(["transform", 1, 0, 0, 1, 5, 0], line, bar)).toEqual([
    { x0: 15, x1: 115, y0: 50, y1: 50 },
    { x0: 15, x1: 115, y0: 79.5, y1: 79.5 },
  ]);
});

it("leaves out areas, curves, ticks, and what is only a border of letters", () => {
  const area = path("fill", 0, 10, 20, 1, 110, 20, 1, 110, 60, 1, 10, 60, 4);
  const curve = path("stroke", 0, 10, 20, 2, 20, 20, 60, 21, 110, 20);
  expect(read(area, curve, path("stroke", 0, 10, 10, 1, 13, 10))).toEqual([]);
});
