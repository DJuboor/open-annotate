/** Drawing shapes on a canvas, and finding the one under the pointer. */
import { edgesOf, onPage, placesOf } from "../table/grid";
import type { Payloads } from "../types";
import {
  areaOfRing,
  around,
  type Bounds,
  clamp,
  corners,
  nearestOnOutline,
  overlaps,
  type Point,
  rotate,
  type Shape,
  type ShapeData,
  toSegment,
} from "./geometry";
import { outlineOf } from "./mask";
import { sideOf } from "./sides";

/** Where the picture is on screen: a point of it is drawn at point * scale + (x, y). */
export interface View {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
  /** How much higher than wide a pixel is. Only in scans it is something else than 1. */
  readonly tall?: number;
}

export const toScreen = (view: View, [x, y]: Point): Point => [
  x * view.scale + view.x,
  y * view.scale * (view.tall ?? 1) + view.y,
];
export const toPicture = (view: View, [x, y]: Point): Point => [
  (x - view.x) / view.scale,
  (y - view.y) / (view.scale * (view.tall ?? 1)),
];

/** What is worth keeping about a shape. Data never changes in place, so it is the key. */
interface Form {
  readonly bounds: Bounds;
  readonly area: number;
  readonly path: Path2D;
  /** The lines inside of a table, and the cells that are headers. */
  readonly grid?: { lines: Path2D; headers: Path2D };
}
const forms = new WeakMap<ShapeData, Form>();

/** Tracing a large mask takes a while. This says whether it was done before. */
export const isKnown = (shape: Shape): boolean => shape.kind !== "mask" || forms.has(shape.data);

export function formOf(shape: Pick<Shape, "kind" | "data" | "skeleton">): Form {
  let form = forms.get(shape.data);
  if (!form) {
    form = trace(shape);
    // Without its skeleton, keypoints have no lines yet. Only their bounds are of use then.
    if (shape.kind !== "keypoints" || shape.skeleton) forms.set(shape.data, form);
  }
  return form;
}

/** Remembers the outline of a mask that was traced elsewhere, so it need not be done again. */
export function knowMask(data: Payloads["mask"], rings: readonly Float32Array[]): void {
  const path = new Path2D();
  const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  let area = 0;
  for (const ring of rings) {
    let twice = 0;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const [x, y] = [ring[i]!, ring[i + 1]!];
      if (i) path.lineTo(x, y);
      else path.moveTo(x, y);
      twice += (ring[j]! - x) * (ring[j + 1]! + y);
      bounds.x0 = Math.min(bounds.x0, x);
      bounds.x1 = Math.max(bounds.x1, x);
      bounds.y0 = Math.min(bounds.y0, y);
      bounds.y1 = Math.max(bounds.y1, y);
    }
    path.closePath();
    area = Math.max(area, Math.abs(twice) / 2);
  }
  forms.set(data, { bounds, area, path });
}

function pathOf(lines: readonly (readonly (readonly [number, number])[])[], closed: boolean) {
  const path = new Path2D();
  for (const line of lines) {
    for (const [i, [x, y]] of line.entries()) i ? path.lineTo(x, y) : path.moveTo(x, y);
    if (closed) path.closePath();
  }
  return path;
}

function trace({ kind, data, skeleton }: Pick<Shape, "kind" | "data" | "skeleton">): Form {
  switch (kind) {
    case "bbox": {
      const box = data as Payloads["bbox"];
      const points = corners(box);
      return { bounds: around(points), area: box.w * box.h, path: pathOf([points], true) };
    }
    case "table": {
      const table = data as Payloads["table"];
      const points = corners(table);
      const [bounds, area] = [around(points), table.w * table.h];
      return { bounds, area, path: pathOf([points], true), grid: gridOf(table) };
    }
    case "polygon": {
      const { rings } = data as Payloads["polygon"];
      const bounds = around(rings.flat());
      return { bounds, area: areaOfRing(rings[0]!), path: pathOf(rings, true) };
    }
    case "mask": {
      const rings = outlineOf(data as Payloads["mask"]);
      const bounds = around(rings.flat());
      const area = rings.reduce((sum, ring) => Math.max(sum, areaOfRing(ring)), 0);
      return { bounds, area, path: pathOf(rings, true) };
    }
    case "polyline": {
      const { points } = data as Payloads["polyline"];
      return { bounds: around(points), area: 0, path: pathOf([points], false) };
    }
    case "keypoints": {
      const { points } = data as Payloads["keypoints"];
      const at = (id: string) => points[id] as [number, number, number] | undefined;
      const lines = (skeleton?.edges ?? []).flatMap(([a, b]) => {
        const [from, to] = [at(a), at(b)];
        return from && to ? [[from, to] as unknown as Point[]] : [];
      });
      return { bounds: around(Object.values(points)), area: 0, path: pathOf(lines, false) };
    }
  }
}

/** Lines stop where a cell goes over them. */
function gridOf(table: Payloads["table"]): Form["grid"] {
  const places = placesOf(table);
  const [rows, columns] = [edgesOf(table, "row"), edgesOf(table, "column")];
  const at = (row: number, column: number) => onPage(table, [columns[column]!, rows[row]!]);
  const lines: Point[][] = [];
  const headers: Point[][] = [];
  places.forEach((cells, r) => {
    cells.forEach((cell, c) => {
      if (places[r + 1] && places[r + 1]![c] !== cell) lines.push([at(r + 1, c), at(r + 1, c + 1)]);
      if (cells[c + 1] && cells[c + 1] !== cell) lines.push([at(r, c + 1), at(r + 1, c + 1)]);
      if (cell?.header) headers.push([at(r, c), at(r, c + 1), at(r + 1, c + 1), at(r + 1, c)]);
    });
  });
  return { lines: pathOf(lines, false), headers: pathOf(headers, true) };
}

/** The part of the picture that is on screen. */
export function visiblePart(view: View, width: number, height: number): Bounds {
  const [x0, y0] = toPicture(view, [0, 0]);
  const [x1, y1] = toPicture(view, [width, height]);
  return { x0, y0, x1, y1 };
}

export interface Look {
  /** How strongly shapes are filled, from 0 to 1. Masks get more of it. */
  fill: number;
  /** Names on everything, not only on what is selected. */
  names: boolean;
}

const OUTSIDE = 1.5; // from the edge of a box to the middle of a line that lies around it
const TINY = 5; // smaller on screen than this, a shape is only a dot
const JOINT = 3.5;
/** A label that is only a point, such as a tree from above. Nothing else shows where it is. */
const POINT = 5;
/** Somebody who is smaller than so many pixels gets smaller joints and thinner lines. */
const SMALL_BODY = 90;
export const HANDLE = 4;

/** From here on, what is drawn is in pixels of the picture. */
export const inPicture = (ctx: CanvasRenderingContext2D, view: View, ratio: number) => {
  const wide = ratio * view.scale;
  ctx.setTransform(wide, 0, 0, wide * (view.tall ?? 1), ratio * view.x, ratio * view.y);
};
const onScreen = (ctx: CanvasRenderingContext2D, ratio: number) =>
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

const EDGED = 1500; // shapes; with more, moving the picture has to stay smooth
const HOUSE = 36; // of so many areas, those that are smaller on screen get thinner lines

/**
 * Draws all shapes. Thousands of them are normal, so each costs as little as possible.
 *
 * @returns Whether everything was drawn. Masks that were not traced yet are left for the next
 *   call once this one took too long.
 */
export function drawShapes(
  ctx: CanvasRenderingContext2D,
  shapes: readonly Shape[],
  view: View,
  size: { width: number; height: number; ratio: number },
  look: Look,
): boolean {
  const seen = visiblePart(view, size.width, size.height);
  const px = 1 / view.scale;
  const until = performance.now() + 12;
  const hatch = 1 / (view.scale * size.ratio);
  const lines = { solid: [], dashed: [5 * px, 3.5 * px], ghost: [0, 4.5 * px] };
  let complete = true;
  let drawn = 0;
  let line: keyof typeof lines = "solid";
  inPicture(ctx, view, size.ratio);
  ctx.lineJoin = "round";
  for (const shape of shapes) {
    if (!isKnown(shape) && performance.now() > until) {
      complete = false;
      continue;
    }
    const { bounds, path, grid } = formOf(shape);
    if (!overlaps(bounds, seen)) continue;
    const { kind, color, look: made } = shape;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    const w = bounds.x1 - bounds.x0;
    const h = bounds.y1 - bounds.y0;
    if (Math.max(w, h) < TINY * px && kind !== "keypoints") {
      ctx.fillRect(bounds.x0, bounds.y0, Math.max(w, 2 * px), Math.max(h, 2 * px));
      continue;
    }
    if ((made ?? "solid") !== line) {
      line = made ?? "solid";
      ctx.setLineDash(lines[line]);
      ctx.lineCap = line === "ghost" ? "round" : "butt"; // a round line of no length is a dot
    }
    const area = kind !== "polyline" && kind !== "keypoints";
    if (area && made !== "ghost" && look.fill > 0) {
      ctx.globalAlpha = kind === "mask" ? Math.min(1, look.fill * 3) : look.fill;
      if (kind === "bbox" && !(shape.data as Payloads["bbox"]).r)
        ctx.fillRect(bounds.x0, bounds.y0, w, h);
      else ctx.fill(grid?.headers ?? path, "evenodd"); // what a table says has to stay readable
      ctx.globalAlpha = 1;
    }
    if (shape.crowd) drawHatch(ctx, shape, hatch);
    const out = shape.outside ? OUTSIDE * px : 0;
    const outline = () => {
      if (kind === "bbox" && !(shape.data as Payloads["bbox"]).r)
        ctx.strokeRect(bounds.x0 - out, bounds.y0 - out, w + 2 * out, h + 2 * out);
      else ctx.stroke(path);
    };
    const large = Math.max(w, h) * view.scale;
    let share = kind === "keypoints" && large ? bodyShare(large) : 1;
    // Or a city seen from far away would be nothing but outlines.
    if (area && shapes.length > EDGED) share = clamp(large / HOUSE, 0.3, 1);
    const width = (made === "ghost" ? 2.75 : area ? 2 : 2.25) * share;
    // A thin edge of the opposite brightness keeps every color visible on every picture.
    if (++drawn < EDGED) {
      ctx.strokeStyle = isDark(color) ? "rgb(255 255 255 / 0.4)" : "rgb(0 0 0 / 0.4)";
      ctx.lineWidth = (width + 1.75 * share) * px;
      outline();
      ctx.strokeStyle = color;
    }
    ctx.lineWidth = width * px;
    outline();
    if (grid) drawLines(ctx, grid.lines, px);
    if (kind === "bbox" || kind === "table")
      drawFront(ctx, shape.data as Payloads["bbox"], color, px);
    if (kind === "keypoints") {
      drawLimbs(ctx, shape, width * px);
      ctx.setLineDash([]);
      drawJoints(ctx, shape, px, large || shapes.length > EDGED ? JOINT * share : POINT);
      ctx.setLineDash(lines[line]);
    }
  }
  ctx.setLineDash([]);
  ctx.lineCap = "butt";
  if (look.names) {
    const taken: Bounds[] = [];
    for (const shape of shapes) if (isKnown(shape)) drawName(ctx, shape, view, size, taken);
  }
  return complete;
}

/** The lines of a table, which is how people see that they are between the words. */
function drawLines(ctx: CanvasRenderingContext2D, lines: Path2D, px: number): void {
  ctx.lineWidth = px;
  ctx.stroke(lines);
}

const hatches = new Map<string, CanvasPattern>();

/** Lines across a crowd. They are as far apart on screen at every zoom. */
function drawHatch(ctx: CanvasRenderingContext2D, shape: Shape, scale: number): void {
  const size = Math.round(9 * (window.devicePixelRatio || 1));
  const key = `${shape.color} ${size}`;
  let pattern = hatches.get(key);
  if (!pattern) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const tile = canvas.getContext("2d")!;
    for (const [color, width] of [
      [isDark(shape.color) ? "rgb(255 255 255 / 0.5)" : "rgb(0 0 0 / 0.45)", 0.36],
      [shape.color, 0.2],
    ] as const) {
      tile.strokeStyle = color;
      tile.lineWidth = size * width;
      tile.beginPath();
      for (const x of [-size, 0, size]) {
        tile.moveTo(x - 2, size + 2);
        tile.lineTo(x + size + 2, -2);
      }
      tile.stroke();
    }
    pattern = ctx.createPattern(canvas, "repeat")!;
    hatches.set(key, pattern);
  }
  pattern.setTransform(new DOMMatrix().scale(scale));
  const before = ctx.fillStyle;
  ctx.fillStyle = pattern;
  ctx.globalAlpha = 0.45; // what lies in the crowd has to stay visible
  ctx.fill(formOf(shape).path, "evenodd");
  ctx.globalAlpha = 1;
  ctx.fillStyle = before;
}

/** A small arrow on the side of a turned box that is its front: the top before it was turned. */
function drawFront(
  ctx: CanvasRenderingContext2D,
  box: Payloads["bbox"],
  color: string,
  px: number,
): void {
  if (!box.r || Math.max(box.w, box.h) < 14 * px) return;
  const size = 5.5 * px;
  const c: Point = [box.x + box.w / 2, box.y + box.h / 2];
  const at = (x: number, y: number) => rotate([c[0] + x, box.y + y], c, box.r ?? 0);
  ctx.beginPath();
  ctx.moveTo(...at(-size, 0));
  ctx.lineTo(...at(0, -size * 1.5));
  ctx.lineTo(...at(size, 0));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
  ctx.lineWidth = 1.25 * px;
  ctx.stroke();
  ctx.fill();
}

/** The colors of the sides of a body. When left and right are swapped by mistake, the colors say so. */
const SIDES = { left: "#38a3ff", right: "#ff8a1f" };

/** How much of their usual size joints and lines have on somebody of this size on the screen. */
const bodyShare = (size: number): number => Math.max(0.35, Math.min(1, size / SMALL_BODY));

/** What a joint is painted with: its own color, or that of its side. */
const jointColor = (shape: Shape, id: string): string => {
  const joint = shape.skeleton?.points.find((p) => p.id === id);
  const side = joint && sideOf(joint);
  return joint?.color ?? (side ? SIDES[side] : shape.color);
};

/** The lines of a skeleton whose ends share a color, over those that have the one of the class. */
function drawLimbs(ctx: CanvasRenderingContext2D, shape: Shape, width: number): void {
  const { points } = shape.data as Payloads["keypoints"];
  ctx.lineWidth = width;
  for (const [a, b] of shape.skeleton?.edges ?? []) {
    const [from, to] = [points[a], points[b]];
    if (!from || !to) continue;
    const color = jointColor(shape, a);
    if (color === shape.color || color !== jointColor(shape, b)) continue;
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(from[0], from[1]);
    ctx.lineTo(to[0], to[1]);
    ctx.stroke();
  }
}

/** Joints of a skeleton: filled when they can be seen, hollow when something hides them. */
function drawJoints(ctx: CanvasRenderingContext2D, shape: Shape, px: number, radius: number) {
  const { points } = shape.data as Payloads["keypoints"];
  ctx.lineWidth = Math.min(1.5, radius * 0.43) * px;
  for (const [id, [x, y, visible]] of Object.entries(points)) {
    const color = jointColor(shape, id);
    ctx.beginPath();
    ctx.arc(x, y, radius * px, 0, 7);
    ctx.fillStyle = visible === 2 ? color : "#fff";
    ctx.strokeStyle = visible === 2 ? "#fff" : color;
    ctx.fill();
    ctx.stroke();
  }
}

/** A shape that is selected or under the pointer, drawn on top of the others. */
export function drawMarked(
  ctx: CanvasRenderingContext2D,
  shape: Shape,
  view: View,
  ratio: number,
  how: { selected: boolean; fill: number },
): void {
  const form = formOf(shape);
  const px = 1 / view.scale;
  let { path } = form;
  if (shape.outside && shape.kind === "bbox" && !shape.data.r) {
    const { x0, y0, x1, y1 } = form.bounds;
    const out = OUTSIDE * px;
    path = new Path2D();
    path.rect(x0 - out, y0 - out, x1 - x0 + 2 * out, y1 - y0 + 2 * out);
  }
  inPicture(ctx, view, ratio);
  ctx.lineJoin = "round";
  const line = shape.kind === "polyline" || shape.kind === "keypoints";
  if (!line && how.fill > 0) {
    ctx.fillStyle = shape.color;
    ctx.globalAlpha = how.fill;
    ctx.fill(form.grid?.headers ?? path, "evenodd");
    ctx.globalAlpha = 1;
  }
  if (shape.crowd) drawHatch(ctx, shape, 1 / (view.scale * ratio));
  if (how.selected) {
    // A light line around the colored one keeps it visible on any picture.
    ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
    ctx.lineWidth = (line ? 5 : 4) * px;
    ctx.stroke(path);
  }
  ctx.strokeStyle = shape.color;
  ctx.lineWidth = (line ? 3 : 2) * px;
  ctx.stroke(path);
  if (form.grid) drawLines(ctx, form.grid.lines, px);
  if (shape.kind === "bbox" || shape.kind === "table") drawFront(ctx, shape.data, shape.color, px);
  if (shape.kind !== "keypoints") return;
  drawLimbs(ctx, shape, 3 * px);
  const { x0, y0, x1, y1 } = form.bounds;
  drawJoints(ctx, shape, px, (x1 > x0 || y1 > y0 ? JOINT : POINT) + (shape.between ? -1 : 1));
}

/** Lines and handles have no color of their own, so nobody takes them for a class. */
export const INK = "#0d2429";
/** What is chosen or about to happen: the accent of the light theme, on white it reads anywhere. */
export const ACTIVE = "#00757f";

/** A small thing to grab. */
export function drawHandle(
  ctx: CanvasRenderingContext2D,
  view: View,
  ratio: number,
  point: Point,
  { round = false, active = false, angle = 0, hollow = false, large = false } = {},
): void {
  const [x, y] = toScreen(view, point);
  const usual = large ? HANDLE + 3 : HANDLE;
  const r = active ? usual + 1.5 : usual;
  onScreen(ctx, ratio);
  ctx.translate(x, y);
  if (angle) ctx.rotate((angle * Math.PI) / 180);
  ctx.beginPath();
  if (round) ctx.arc(0, 0, r, 0, 7);
  else ctx.rect(-r, -r, r * 2, r * 2);
  if (hollow && !active) {
    ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
    ctx.lineWidth = 3.5;
    ctx.stroke();
  }
  ctx.fillStyle = active ? ACTIVE : "#fff";
  ctx.strokeStyle = active ? "#fff" : INK;
  ctx.lineWidth = 1.5;
  if (!hollow || active) ctx.fill();
  ctx.stroke();
}

const dark = new Map<string, boolean>();

/** Whether white text can be read well on a color. If not, black can. */
export function isDark(color: string): boolean {
  let known = dark.get(color);
  if (known === undefined) {
    const part = (at: number) => {
      const c = Number.parseInt(color.slice(at, at + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const light = 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
    known = 1.05 / (light + 0.05) >= 3;
    dark.set(color, known);
  }
  return known;
}

type Named = Pick<Shape, "kind" | "data" | "color" | "name">;
interface Room {
  width: number;
  height: number;
  ratio: number;
}
/** Where the name of a shape can stand: at its left or right end, and above or below it. */
type Corner = readonly [isRight: boolean, isBelow: boolean];
const CORNERS: readonly Corner[] = [[false, false], [true, false], [false, true], [true, true]]; // biome-ignore format: one line

/**
 * The name of a shape, just above it or inside when there is no room above. With taken, where names
 * are already, one that would cover another is left out: closer up there is room for it.
 *
 * @returns Whether it is there now.
 */
export function drawName(
  ctx: CanvasRenderingContext2D,
  shape: Named,
  view: View,
  size: Room,
  taken?: Bounds[],
  [isRight, isBelow]: Corner = CORNERS[0]!,
): boolean {
  const { bounds } = formOf(shape);
  const [x, top] = toScreen(view, [bounds.x0, bounds.y0]);
  const [right, bottom] = toScreen(view, [bounds.x1, bounds.y1]);
  if (right < 0 || bottom < 0 || x > size.width || top > size.height) return false;
  onScreen(ctx, size.ratio);
  ctx.font = '600 11px "Hanken Grotesk Variable", system-ui, sans-serif';
  ctx.textBaseline = "middle";
  const width = ctx.measureText(shape.name).width + 10;
  const left = Math.max(0, Math.min(isRight ? right + 1 - width : x - 1, size.width - width));
  const above = top - 19 >= 0 ? top - 19 : Math.max(2, top + 2);
  const below = bottom + 19 <= size.height ? bottom + 2 : Math.min(size.height, bottom) - 19;
  const y = isBelow ? below : above;
  const place = { x0: left, y0: y, x1: left + width, y1: y + 17 };
  if (taken?.some((other) => overlaps(other, place))) return false;
  taken?.push(place);
  ctx.fillStyle = shape.color;
  ctx.beginPath();
  ctx.roundRect(left, y, width, 17, 3);
  ctx.fill();
  ctx.fillStyle = isDark(shape.color) ? "#fff" : "#111";
  ctx.fillText(shape.name, left + 5, y + 9);
  return true;
}

/**
 * The names of versions of one thing. Each stands at the corner that is farthest from the same
 * corner of the others, so that everybody sees which one is whose.
 */
export function drawVersionNames(
  ctx: CanvasRenderingContext2D,
  shapes: readonly Named[],
  view: View,
  size: Room,
): void {
  const taken: Bounds[] = [];
  const at = (shape: Named, [isRight, isBelow]: Corner): Point => {
    const { x0, y0, x1, y1 } = formOf(shape).bounds;
    return [isRight ? x1 : x0, isBelow ? y1 : y0];
  };
  for (const shape of shapes) {
    const apart = (corner: Corner) => {
      const [x, y] = at(shape, corner);
      const others = shapes.filter((other) => other !== shape).map((other) => at(other, corner));
      return Math.min(...others.map((other) => Math.hypot(other[0] - x, other[1] - y)));
    };
    CORNERS.toSorted((a, b) => apart(b) - apart(a)).some((corner) =>
      drawName(ctx, shape, view, size, taken, corner),
    );
  }
}

/** An arrow between two points of the screen, with a name when there is one to show. */
export function drawArrow(
  ctx: CanvasRenderingContext2D,
  size: { ratio: number },
  [x0, y0]: Point,
  [x1, y1]: Point,
  color: string,
  name?: string,
): void {
  const angle = Math.atan2(y1 - y0, x1 - x0);
  const wing = (turn: number): Point => [
    x1 - 9 * Math.cos(angle + turn),
    y1 - 9 * Math.sin(angle + turn),
  ];
  onScreen(ctx, size.ratio);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.moveTo(...wing(0.45));
  ctx.lineTo(x1, y1);
  ctx.lineTo(...wing(-0.45));
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
  ctx.lineWidth = name ? 5 : 3.5;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = name ? 2 : 1.25;
  ctx.stroke();
  ctx.lineCap = "butt";
  if (!name) return;
  ctx.font = '600 11px "Hanken Grotesk Variable", system-ui, sans-serif';
  ctx.textBaseline = "middle";
  const width = ctx.measureText(name).width + 10;
  const [x, y] = [(x0 + x1) / 2 - width / 2, (y0 + y1) / 2 - 8.5];
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, width, 17, 3);
  ctx.fill();
  ctx.fillStyle = isDark(color) ? "#fff" : "#111";
  ctx.fillText(name, x + 5, y + 9);
}

let scratch: CanvasRenderingContext2D | null = null;

/** Whether a point is in the filled part of a shape. */
export function contains(shape: Shape, [x, y]: Point): boolean {
  if (shape.kind === "polyline" || shape.kind === "keypoints") return false;
  const { bounds, path } = formOf(shape);
  if (x < bounds.x0 || x > bounds.x1 || y < bounds.y0 || y > bounds.y1) return false;
  scratch ??= document.createElement("canvas").getContext("2d")!;
  return scratch.isPointInPath(path, x, y, "evenodd");
}

/** How far a point is from what is drawn of a shape: its outline, its line, its joints. */
function distanceTo(shape: Shape, point: Point): number {
  if (shape.kind === "mask") return Infinity;
  if (shape.kind !== "keypoints") return nearestOnOutline(shape, point)?.distance ?? Infinity;
  const { points } = shape.data;
  let nearest = Infinity;
  for (const [x, y] of Object.values(points))
    nearest = Math.min(nearest, Math.hypot(x - point[0], y - point[1]));
  for (const [a, b] of shape.skeleton?.edges ?? []) {
    const [from, to] = [points[a], points[b]];
    if (!from || !to) continue;
    const { distance } = toSegment(point, [from[0], from[1]], [to[0], to[1]]);
    nearest = Math.min(nearest, distance);
  }
  return nearest;
}

/**
 * Everything under a point, the most likely first: outlines close to it, then what lies around
 * it from small to large, so that a small thing on top of a large one can be reached. Inside of
 * several shapes whose outlines are about equally close, such as an amount in a line of a table,
 * the smallest is meant.
 */
export function pick(shapes: readonly Shape[], point: Point, reach: number): Shape[] {
  const found: { shape: Shape; distance: number; area: number; inside: boolean }[] = [];
  for (const shape of shapes) {
    if (shape.look === "ghost" || !isKnown(shape)) continue;
    const { bounds, area } = formOf(shape);
    if (
      point[0] < bounds.x0 - reach ||
      point[0] > bounds.x1 + reach ||
      point[1] < bounds.y0 - reach ||
      point[1] > bounds.y1 + reach
    )
      continue;
    const distance = distanceTo(shape, point);
    const inside = contains(shape, point);
    if (inside || distance <= reach) found.push({ shape, distance, area, inside });
  }
  const near = found.filter((f) => f.distance <= reach).sort((a, b) => a.distance - b.distance);
  const over = found.filter((f) => f.distance > reach).sort((a, b) => a.area - b.area);
  const sorted = [...near, ...over];
  const [nearest] = near;
  if (nearest?.inside) {
    const most = nearest.distance + reach / 2;
    const alike = found.filter((f) => f.inside && f.distance <= most);
    const smallest = alike.reduce((a, b) => (b.area < a.area ? b : a), nearest);
    sorted.sort((a, b) => Number(b === smallest) - Number(a === smallest));
  }
  return sorted.map((f) => f.shape);
}
