/** Measures on a picture in what it shows: meters of a mosaic, micrometers of a slide. */
import type { Schemas } from "@/api/client";
import { formOf } from "../canvas/draw";
import { areaOfRing, type Point, type Shape } from "../canvas/geometry";
import { measure } from "../canvas/mask";
import type { Payloads } from "../types";

type Place = Schemas["GroundView"];
type Units = readonly (readonly [size: number, name: string])[];

// The earth of WGS 84, which is a little flat at its poles.
const EQUATOR = 6_378_137;
const FLAT = 0.006_694_38;
const RADIAN = Math.PI / 180;

// From the largest one.
const METERS: Units = [[1000, "km"], [1, "m"], [0.01, "cm"]]; // biome-ignore format: a table
const SQUARE_METERS: Units = [[1e6, "km²"], [1e4, "ha"], [1, "m²"], [1e-4, "cm²"]]; // biome-ignore format: a table
const MICRONS: Units = [[1000, "mm"], [1, "µm"]]; // biome-ignore format: a table
const SQUARE_MICRONS: Units = [[1e6, "mm²"], [1, "µm²"]]; // biome-ignore format: a table

/** 0.0372 with METERS → 3.72 cm. Two numbers share the unit of the larger one. */
function inUnits(numbers: number[], units: Units): string {
  const most = Math.max(...numbers);
  const [size, name] = units.find(([size]) => most >= size) ?? units.at(-1)!;
  const said = numbers.map((n) =>
    (n / size).toLocaleString("en-US", { maximumSignificantDigits: 3 }),
  );
  return `${said.join(" × ")} ${name}`;
}

export class Ruler {
  constructor(
    private readonly place: Place,
    private readonly width: number,
    private readonly height: number,
  ) {}

  /** Where a point is: on the earth, or on the glass, from the upper left corner. */
  where(point: Point): string {
    if (this.place.microns)
      return `${this.way([0, 0], point)
        .map((n) => (n / 1000).toFixed(3))
        .join(", ")} mm`;
    const [longitude, latitude] = this.degrees(point);
    const say = (n: number, [plus, minus]: string) =>
      `${Math.abs(n).toFixed(6)}° ${n < 0 ? minus : plus}`;
    return `${say(latitude, "NS")}, ${say(longitude, "EW")}`;
  }

  /** How long a line is, or how wide and high something else. */
  size(shape: Shape): string {
    const units = this.place.microns ? MICRONS : METERS;
    if (shape.kind === "polyline") {
      const points = (shape.data as Payloads["polyline"]).points as Point[];
      const parts = points.slice(1).map((to, i) => Math.hypot(...this.way(points[i]!, to)));
      return inUnits([parts.reduce((sum, n) => sum + n)], units);
    }
    const { x0, y0, x1, y1 } = formOf(shape).bounds;
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    const width = Math.hypot(...this.way([x0, y], [x1, y]));
    const height = Math.hypot(...this.way([x, y0], [x, y1]));
    return inUnits([width, height], units);
  }

  /** The area of a shape without its holes, or null when it has none. */
  area(shape: Shape): string | null {
    const pixels = pixelsOf(shape);
    if (!pixels) return null;
    const { x0, y0, x1, y1 } = formOf(shape).bounds;
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    // How large a pixel is in the middle of the shape.
    const right = this.way([x - 0.5, y], [x + 0.5, y]);
    const down = this.way([x, y - 0.5], [x, y + 0.5]);
    const one = Math.abs(right[0] * down[1] - right[1] * down[0]);
    return inUnits([pixels * one], this.place.microns ? SQUARE_MICRONS : SQUARE_METERS);
  }

  /** The way from one point to another, in meters to the east and north, or in micrometers. */
  private way(a: Point, b: Point): Point {
    const { microns } = this.place;
    if (microns) return [(b[0] - a[0]) * microns[0]!, (b[1] - a[1]) * microns[1]!];
    const [from, to] = [this.degrees(a), this.degrees(b)];
    const latitude = ((from[1] + to[1]) / 2) * RADIAN;
    const bend = 1 - FLAT * Math.sin(latitude) ** 2;
    const across = EQUATOR / Math.sqrt(bend);
    const along = (across * (1 - FLAT)) / bend;
    return [
      (to[0] - from[0]) * RADIAN * across * Math.cos(latitude),
      (to[1] - from[1]) * RADIAN * along,
    ];
  }

  /** Longitude and latitude of a point, straight between the points of the grid around it. */
  private degrees([x, y]: Point): Point {
    const grid = this.place.degrees!;
    const side = Math.sqrt(grid.length);
    const across = (x / this.width) * (side - 1);
    const down = (y / this.height) * (side - 1);
    const column = Math.max(0, Math.min(side - 2, Math.floor(across)));
    const row = Math.max(0, Math.min(side - 2, Math.floor(down)));
    const [u, v] = [across - column, down - row];
    const at = (i: number) => {
      const [a, b] = [row * side + column, (row + 1) * side + column];
      const upper = grid[a]![i]! * (1 - u) + grid[a + 1]![i]! * u;
      const lower = grid[b]![i]! * (1 - u) + grid[b + 1]![i]! * u;
      return upper * (1 - v) + lower * v;
    };
    return [at(0), at(1)];
  }
}

function pixelsOf({ kind, data }: Shape): number {
  if (kind === "bbox" || kind === "table")
    return (data as Payloads["bbox"]).w * (data as Payloads["bbox"]).h;
  if (kind === "mask") return measure(data as Payloads["mask"]).area;
  if (kind !== "polygon") return 0;
  const rings = (data as Payloads["polygon"]).rings as Point[][];
  // A ring inside of another is a hole, and one inside of a hole is filled again.
  return rings.reduce((sum, ring) => {
    const around = rings.filter((other) => other !== ring && isInside(ring[0]!, other)).length;
    return sum + areaOfRing(ring) * (around % 2 ? -1 : 1);
  }, 0);
}

function isInside([x, y]: Point, ring: readonly Point[]): boolean {
  let inside = false;
  for (const [i, [ax, ay]] of ring.entries()) {
    const [bx, by] = ring.at(i - 1)!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
