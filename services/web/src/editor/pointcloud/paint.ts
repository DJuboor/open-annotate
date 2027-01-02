/** Draws boxes, handles and distances on top of the points. */
import { ACTIVE, drawArrow, drawVersionNames, isDark } from "../canvas/draw";
import type { Cloud } from "./cloud";
import { type Box, cornersOf, placeIn, pointOf, type Vec } from "./cuboid";
import { boundsOf, type Lens, type Rect, type Seen, SIDE_NAMES, SIDES, type Side } from "./eye";
import { handlesOf } from "./handles";
import type { Mark, Viewer } from "./viewer";

const FONT = '600 11px "Hanken Grotesk Variable", system-ui, sans-serif';
const QUIET = '11px "Hanken Grotesk Variable", system-ui, sans-serif';

export interface Grid {
  lines: Float32Array;
  /** Distances to write along the grid. */
  marks: { at: Vec; text: string }[];
}

/** Lines on the ground, 40 at most in each direction, with their distance from the sensor. */
export function gridLines({ min, max, offset }: Cloud, zero: Vec, level: number): Grid {
  const span = Math.max(max[0] - min[0], max[1] - min[1]);
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => span / s <= 40) ?? 5000;
  // In maps the numbers are coordinates, so lines lie on round ones.
  const origin = [0, 1].map((i) => zero[i]! - (offset[i]! % step)) as [number, number];
  const at = (i: 0 | 1) => {
    const first = Math.ceil((min[i] - origin[i]) / step);
    const last = Math.floor((max[i] - origin[i]) / step);
    return Array.from({ length: Math.max(0, last - first + 1) }, (_, k) => (first + k) * step);
  };
  const lines: number[] = [];
  const marks: Grid["marks"] = [];
  const z = level;
  const [middleX, middleY] = [0, 1].map((i) => (offset[i] ? min[i]! : zero[i]!)) as [
    number,
    number,
  ];
  const text = (v: number, i: 0 | 1) =>
    `${Math.round(offset[i] ? v + offset[i] - (offset[i] % step) : Math.abs(v))} m`;
  for (const x of at(0)) {
    lines.push(origin[0] + x, min[1], z, origin[0] + x, max[1], z);
    if (x) marks.push({ at: [origin[0] + x, middleY, z], text: text(x, 0) });
  }
  for (const y of at(1)) {
    lines.push(min[0], origin[1] + y, z, max[0], origin[1] + y, z);
    if (y) marks.push({ at: [middleX, origin[1] + y, z], text: text(y, 1) });
  }
  return { lines: new Float32Array(lines), marks };
}

export function paint(ctx: CanvasRenderingContext2D, viewer: Viewer): void {
  const { current } = viewer;
  const { main, sides } = viewer.stage;
  const { readOnly } = viewer.session.state;
  const isMain = viewer.stage.paneOf("main").width > 0;
  if (isMain)
    inside(ctx, main.rect, () => {
      drawDistances(ctx, viewer);
      drawMarks(ctx, viewer, main);
      drawLinks(ctx, viewer, main);
      if (viewer.sketch) drawSketch(ctx, viewer, main);
      if (current && viewer.canPull("main")) drawHandles(ctx, viewer, "top", current.box, main);
      if (viewer.spot?.pane === "camera") drawSpot(ctx, viewer.spot.at, main);
    });
  for (const name of SIDE_NAMES) {
    const lens = sides[name];
    if (!lens || !current) continue;
    inside(ctx, lens.rect, () => {
      drawMarks(ctx, viewer, lens, { box: current.box, side: name });
      if (!readOnly) drawHandles(ctx, viewer, name, current.box, lens);
      drawSize(ctx, name, current.box, lens.rect);
    });
  }
  drawPhoto(ctx, viewer);
}

/** The picture of a camera with the boxes in it. */
function drawPhoto(ctx: CanvasRenderingContext2D, viewer: Viewer): void {
  const { photo } = viewer;
  const { x, y, width, height } = viewer.stage.paneOf("camera") ?? {};
  if (!photo || !width || !height) return;
  const { image, part, lens, now } = photo;
  // The copy is smaller than the original, whose pixels the calibration is about.
  const [across, down] = [
    image.width / viewer.photoSize.width,
    image.height / viewer.photoSize.height,
  ];
  inside(ctx, lens.rect, () => {
    ctx.drawImage(
      image,
      part.x * across,
      part.y * down,
      part.width * across,
      part.height * down,
      x!,
      y!,
      width,
      height,
    );
    // Boxes would lie in the wrong places of a picture from another scan.
    if (now) drawMarks(ctx, viewer, lens, "photo");
    if (now && viewer.spot?.pane === "main") drawSpot(ctx, viewer.spot.at, lens);
  });
}

/** A ring where the pointer is in the other view. */
function drawSpot(ctx: CanvasRenderingContext2D, at: Vec, lens: Lens): void {
  const seen = lens.toScreen(at);
  if (!seen) return;
  ctx.beginPath();
  ctx.arc(...seen, 8, 0, 7);
  ctx.strokeStyle = "rgb(0 0 0 / 0.6)";
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 2;
  ctx.stroke();
}

function inside(ctx: CanvasRenderingContext2D, rect: Rect, draw: () => void): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.width, rect.height);
  ctx.clip();
  draw();
  ctx.restore();
}

function drawDistances(
  ctx: CanvasRenderingContext2D,
  { stage, grid, scanner, state }: Viewer,
): void {
  const { main } = stage;
  ctx.font = QUIET;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillStyle = "#8b8d98";
  let last: Seen = [-1e4, 0];
  for (const { at, text } of state.whole ? [] : grid.marks) {
    const seen = main.toScreen(at);
    if (!seen || Math.hypot(seen[0] - last[0], seen[1] - last[1]) < 44) continue;
    last = seen;
    ctx.fillText(text, ...seen);
  }
  const place = scanner && main.toScreen(scanner);
  if (place) {
    ctx.beginPath();
    ctx.arc(...place, 4.5, 0, 7);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#c9cad1";
    ctx.textAlign = "left";
    ctx.strokeStyle = "rgb(0 0 0 / 0.6)";
    ctx.lineWidth = 3;
    ctx.strokeText("Sensor", place[0] + 9, place[1]);
    ctx.fillText("Sensor", place[0] + 9, place[1]);
  }
  ctx.textAlign = "left";
}

function drawMarks(
  ctx: CanvasRenderingContext2D,
  viewer: Viewer,
  lens: Lens,
  where?: { box: Box; side: Side } | "photo",
): void {
  const near = where === "photo" ? undefined : where;
  const { hovered, selected } = viewer.session.state;
  const strong: Mark[] = [];
  for (const mark of viewer.marks) {
    if (near && !reaches(mark.box, near.box, near.side)) continue;
    if (where === "photo" && !viewer.isPictured(mark, lens)) continue;
    let box = mark.look === "ghost" ? mark.box : (viewer.edits.get(mark.id) ?? mark.box);
    if (where === "photo") box = viewer.pictured(mark, box);
    const now = box === mark.box ? mark : { ...mark, box };
    if (mark.look !== "ghost" && (selected.has(mark.id) || mark.id === hovered)) strong.push(now);
    else drawBox(ctx, now, lens, "normal", !near);
  }
  for (const mark of strong)
    drawBox(ctx, mark, lens, selected.has(mark.id) ? "selected" : "hovered", !near);
  if (where) return;
  const { tags } = viewer.session.state;
  const named = viewer.state.names ? viewer.marks : strong.length <= 40 ? strong : [];
  for (const mark of named) {
    // Its name would lie on the handle that turns it.
    const pulled = mark.id === viewer.current?.id && viewer.canPull("main");
    if (mark.look !== "ghost" && !pulled && !tags.has(mark.id)) drawName(ctx, mark, lens);
  }
  const versions = viewer.marks.flatMap(({ id, color, ...mark }) => {
    const name = tags.get(id);
    const seen = name && boundsOf(viewer.edits.get(id) ?? mark.box, lens);
    if (!name || !seen) return [];
    const { x, y, width: w, height: h } = seen;
    return [{ kind: "bbox" as const, data: { x, y, w, h }, color, name }];
  });
  const { ratio } = viewer.stage.size;
  const { width, height } = lens.rect; // it begins at the corner of the window
  drawVersionNames(ctx, versions, { scale: 1, x: 0, y: 0 }, { width, height, ratio });
}

/** Whether a box is where the side view of another one shows points, not far before or behind. */
function reaches(other: Box, box: Box, side: Side): boolean {
  const { right, up } = SIDES[side];
  const deep = 3 - right[0] - up[0];
  const away = Math.abs(placeIn(box, other.center)[deep]!);
  return away < box.size[deep]! / 2 + Math.hypot(...other.size) / 2;
}

const DASHES = { solid: [], dashed: [5, 3.5], ghost: [0, 4.5] };
const EDGES = [0, 1, 2, 3].flatMap((i) => [
  [i, (i + 1) % 4],
  [i + 4, ((i + 1) % 4) + 4],
  [i, i + 4],
]) as [number, number][];

function drawBox(
  ctx: CanvasRenderingContext2D,
  { box, color, look }: Pick<Mark, "box" | "color" | "look">,
  lens: Lens,
  how: "normal" | "hovered" | "selected",
  filled: boolean,
): void {
  const corners = cornersOf(box);
  ctx.beginPath();
  let seen = false;
  const line = (from: Vec, to: Vec) => {
    const ends = lens.line(from, to);
    if (!ends) return;
    seen = true;
    for (const [i, at] of ends.entries()) i ? ctx.lineTo(...at) : ctx.moveTo(...at);
  };
  for (const [a, b] of EDGES) line(corners[a]!, corners[b]!);
  if (!seen) return;
  // An arrow on the ground from the middle to the front.
  const [l, w, h] = box.size;
  const tip: Vec = [l / 2, 0, -h / 2];
  const wing = Math.min(w, l) * 0.18;
  const at = (x: number, y: number) => pointOf(box, [x, y, -h / 2]);
  line(at(0, 0), pointOf(box, tip));
  line(at(tip[0] - wing, wing), pointOf(box, tip));
  line(at(tip[0] - wing, -wing), pointOf(box, tip));
  ctx.setLineDash(DASHES[look]);
  ctx.lineCap = look === "ghost" ? "round" : "butt";
  ctx.lineJoin = "round";
  if (how === "selected") {
    ctx.strokeStyle = "rgb(255 255 255 / 0.85)";
    ctx.lineWidth = 3.5;
    ctx.stroke();
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = how === "normal" ? (look === "ghost" ? 2.5 : 1.5) : 2;
  ctx.stroke();
  ctx.setLineDash([]);
  // The front is filled, unless that would cover the points somebody is fitting it to.
  if (look === "ghost" || !filled) return;
  const front = [0, 3, 7, 4].map((i) => lens.toScreen(corners[i]!));
  if (front.some((p) => !p)) return;
  ctx.beginPath();
  for (const p of front) ctx.lineTo(...p!);
  ctx.closePath();
  ctx.globalAlpha = how === "normal" ? 0.22 : 0.35;
  ctx.fillStyle = color;
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawTag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string) {
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  const width = ctx.measureText(text).width + 10;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, width, 17, 3);
  ctx.fill();
  ctx.fillStyle = isDark(color) ? "#fff" : "#111";
  ctx.fillText(text, x + 5, y + 9);
}

/** The name above the highest corner. */
function drawName(ctx: CanvasRenderingContext2D, { box, name, color }: Mark, lens: Lens): void {
  const seen = boundsOf(box, lens);
  if (!seen) return;
  const { rect } = lens;
  const { x, y } = seen;
  if (x > rect.x + rect.width || y > rect.y + rect.height || y < rect.y - 40) return;
  drawTag(ctx, name, Math.max(rect.x + 2, x), Math.max(rect.y + 2, y - 21), color);
}

function drawHandles(
  ctx: CanvasRenderingContext2D,
  viewer: Viewer,
  side: Side,
  box: Box,
  lens: Lens,
): void {
  const { handle: near } = viewer;
  const own = lens === viewer.stage.main ? "main" : side;
  for (const [i, { at, pulls }] of handlesOf(side, box, lens).entries()) {
    const active = near?.pane === own && near.index === i;
    const r = viewer.state.touch ? 7.5 : active ? 5.5 : 4;
    ctx.beginPath();
    if (pulls) ctx.rect(at[0] - r, at[1] - r, r * 2, r * 2);
    else ctx.arc(...at, r + 0.5, 0, 7);
    ctx.fillStyle = active ? ACTIVE : "#fff";
    ctx.strokeStyle = active ? "#fff" : ACTIVE;
    ctx.lineWidth = 1.5;
    ctx.fill();
    ctx.stroke();
  }
}

const meters = (v: number) => v.toFixed(2);

/** The size of the two sides that are seen, below the box. */
function drawSize(ctx: CanvasRenderingContext2D, side: Side, box: Box, rect: Rect): void {
  const { right, up, turns } = SIDES[side];
  const angle = box.rotation[turns];
  const size = [meters(box.size[up[0]]!), meters(box.size[right[0]]!)];
  if (side !== "top") size.reverse();
  const text = `${size.join(" × ")} m${side === "top" || Math.abs(angle) >= 0.05 ? `   ${angle.toFixed(1)}°` : ""}`;
  ctx.font = QUIET;
  ctx.textBaseline = "alphabetic";
  const width = ctx.measureText(text).width;
  ctx.fillStyle = "rgb(19 20 24 / 0.75)";
  ctx.fillRect(rect.x + 6, rect.y + rect.height - 23, width + 8, 18);
  ctx.fillStyle = "#e4e4e8";
  ctx.fillText(text, rect.x + 10, rect.y + rect.height - 10);
}

function drawSketch(ctx: CanvasRenderingContext2D, viewer: Viewer, lens: Lens): void {
  const { sketch, owner } = viewer;
  if (!sketch) return;
  const color = owner?.color ?? ACTIVE;
  const box = viewer.boxFrom(sketch);
  drawBox(ctx, { box, color, look: "solid" }, lens, "selected", true);
  const at = lens.toScreen(sketch.width === null ? sketch.to : box.center);
  const text =
    sketch.width === null
      ? `${meters(box.size[0])} m`
      : `${meters(box.size[0])} × ${meters(box.size[1])} m`;
  if (at) drawTag(ctx, text, at[0] + 14, at[1] + 12, color);
}

/** Arrows between boxes that belong together. */
function drawLinks(ctx: CanvasRenderingContext2D, viewer: Viewer, lens: Lens): void {
  const { labels, selected, hovered, hidden, workspace } = viewer.session.state;
  const boxes = new Map(viewer.own.map((m) => [m.id, m.box]));
  const types = workspace.label_schema.relations;
  for (const label of labels.values()) {
    if (label.kind !== "relation" || hidden.has(label.class_id)) continue;
    const { source, target } = label.data;
    const [a, b] = [boxes.get(source), boxes.get(target)];
    const from = a && lens.toScreen(a.center);
    const to = b && lens.toScreen(b.center);
    if (!from || !to) continue;
    const type = types?.find((r) => r.id === label.class_id);
    const chosen = [source, target].some((id) => selected.has(id) || id === hovered);
    ctx.save();
    drawArrow(
      ctx,
      viewer.stage.size,
      [...from],
      [...to],
      type?.color ?? "#e4e4e8",
      chosen ? type?.name : undefined,
    );
    ctx.restore();
  }
}
