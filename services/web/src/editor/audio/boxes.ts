/** Boxes in time and frequency on the spectrogram: where they are, how they look, and their edges. */
import { FAMILY } from "../names";
import type { EditorState } from "../session";
import { isSuggestion } from "../types";
import type { BlockLook, Colors, Lane } from "./draw";
import type { Axis } from "./look";
import { type Area, type Segment, stack } from "./segments";
import type { TapeView } from "./tape";

const FONT = `11px ${FAMILY}`;
const LEAST = 3; // pixels, also of what lies outside of the frequencies that are shown
const CORNER = 7;
const SMALL = 24;

/** Which edges of a box are meant: none for all of it. */
export interface Sides {
  x?: "start" | "end";
  y?: "low" | "high";
}
interface Corners {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Where the spectrogram is, and what it shows. */
export class Field {
  constructor(
    readonly view: TapeView,
    readonly axis: Axis,
    readonly top: number,
    readonly height: number,
    /** Room at the left that names leave, where the frequencies stand on the spectrogram. */
    readonly aside = 0,
  ) {}

  has(y: number): boolean {
    return y >= this.top && y < this.top + this.height;
  }

  /** The frequency at a height of the screen, as far as the spectrogram goes. */
  frequencyAt(y: number): number {
    const share = 1 - (y - this.top) / this.height;
    return this.axis.frequencyAt(Math.max(0, Math.min(1, share)));
  }

  /** A box without frequencies is as high as the spectrogram. */
  cornersOf({ start, end, band = this.axis.band }: Area): Corners {
    const { view, axis, top, height } = this;
    const y = (hz: number) =>
      top + height * (1 - Math.max(0, Math.min(1, axis.heightOf(Math.max(hz, axis.low)))));
    const high = Math.min(y(band.high), top + height - LEAST);
    return {
      left: (start - view.from) * view.scale,
      right: Math.max((end - view.from) * view.scale, (start - view.from) * view.scale + LEAST),
      top: high,
      bottom: Math.max(y(band.low), high + LEAST),
    };
  }

  /** The edges of a box close to a point, or nothing when the point is not on the box. */
  sidesAt(area: Area, x: number, y: number, grip: number): Sides | null {
    const { left, right, top, bottom } = this.cornersOf(area);
    if (x < left - grip || x > right + grip || y < top - grip || y > bottom + grip) return null;
    // Small ones can still be moved.
    const [wide, tall] = [Math.min(grip, (right - left) / 4), Math.min(grip, (bottom - top) / 4)];
    const sides: Sides = {};
    if (x <= left + wide) sides.x = "start";
    else if (x >= right - wide) sides.x = "end";
    if (y <= top + tall) sides.y = "high";
    else if (y >= bottom - tall) sides.y = "low";
    return sides;
  }

  /** Of boxes over each other, the one whose edge is closest, so that each can be reached. */
  closest(segments: readonly Segment[], x: number, y: number, grip: number): Segment | undefined {
    let found: Segment | undefined;
    let least = Number.POSITIVE_INFINITY;
    for (const segment of segments) {
      if (!this.sidesAt(segment, x, y, grip)) continue;
      const { left, right, top, bottom } = this.cornersOf(segment);
      const far = Math.min(...[x - left, right - x, y - top, bottom - y].map(Math.abs));
      if (far < least) [found, least] = [segment, far];
    }
    return found;
  }

  /** A box after a drag from one point to another, by what of it was taken hold of. */
  dragged(before: Area, sides: Sides, by: { ms: number; y: number }, duration: number): Area {
    const { axis, view, height } = this;
    let { start, end } = before;
    const own = before.band ?? axis.band;
    // Where frequencies are not evenly spread, a box keeps its height on the screen.
    const moved = (hz: number) => {
      const at = Math.max(0, Math.min(1, axis.heightOf(Math.max(hz, axis.low)) - by.y / height));
      return axis.frequencyAt(at);
    };
    let { low, high } = own;
    if (!sides.x && !sides.y) {
      const ms = Math.max(-start, Math.min(duration - end, by.ms));
      [start, end] = [start + ms, end + ms];
      const tall = axis.heightOf(high) - axis.heightOf(Math.max(low, axis.low));
      const bottom = Math.max(0, Math.min(1 - tall, axis.heightOf(Math.max(low, axis.low)) - by.y / height)); // biome-ignore format: one thought
      if (by.y) [low, high] = [axis.frequencyAt(bottom), axis.frequencyAt(bottom + tall)];
    }
    // An edge that is dragged over the other one takes its place.
    if (sides.x === "start") start = Math.max(0, start + by.ms);
    if (sides.x === "end") end = Math.min(duration, end + by.ms);
    if (sides.y === "low") low = moved(low);
    if (sides.y === "high") high = moved(high);
    const least = 1 / view.scale;
    if (end < start) [start, end] = [end, start];
    if (high < low) [low, high] = [high, low];
    return { start, end: Math.max(end, start + Math.min(1, least)), band: { low, high } };
  }
}

export function cursorFor({ x, y }: Sides): string {
  if (x && y) return (x === "start") === (y === "high") ? "nwse-resize" : "nesw-resize";
  return x ? "ew-resize" : y ? "ns-resize" : "move";
}

export function drawBox(
  ctx: CanvasRenderingContext2D,
  field: Field,
  width: number,
  area: Area,
  name: string,
  color: string,
  look: BlockLook,
  colors: Colors,
  /** The line of its name, where boxes of full height have theirs beside each other. */
  line = 0,
): void {
  const { left, right, top, bottom } = field.cornersOf(area);
  if (right < 0 || left > width) return;
  const [w, h] = [right - left, bottom - top];
  ctx.globalAlpha = look.selected
    ? 0.18
    : look.hovered
      ? 0.16
      : look.theirs || look.open || look.aside
        ? 0
        : 0.08;
  ctx.fillStyle = color;
  ctx.fillRect(left, top, w, h);
  ctx.globalAlpha = look.aside ? 0.3 : 1;
  // A light line around it, so that it can be seen on dark sound as well.
  ctx.strokeStyle = colors.surface;
  ctx.lineWidth = look.selected ? 4 : 3;
  ctx.strokeRect(left, top, w, h);
  ctx.strokeStyle = color;
  ctx.lineWidth = look.selected ? 2 : 1.5;
  if (look.open || look.theirs) ctx.setLineDash(look.theirs ? [2, 3] : [5, 3]);
  ctx.strokeRect(left, top, w, h);
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  // On a small box they would hide the call. Its edges can be taken hold of all the same.
  if (look.selected && !look.theirs && area.band && Math.min(w, h) > SMALL)
    for (const [x, y] of [
      [left, top],
      [right, top],
      [left, bottom],
      [right, bottom],
    ] as const) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(x - CORNER / 2, y - CORNER / 2, CORNER, CORNER, 2);
      ctx.fill();
    }
  if (!name || look.aside) return;
  ctx.font = FONT;
  const wide = ctx.measureText(name).width;
  if (!look.selected && !look.hovered && wide + 8 > w) return;
  // Above the box, or inside where there is no room above. Another version has its name at the
  // lower edge, because both often begin at the same height.
  const isOther = look.theirs && look.selected && area.band;
  const isAbove = !isOther && top - 15 >= field.top;
  const beside = bottom + 15 > field.top + field.height ? bottom - 9 : bottom + 9;
  const x = Math.max(4 + field.aside, left + (isAbove ? 0 : 5));
  const y = isOther ? beside : isAbove ? top - 8 : top + 10 + line * 15;
  ctx.textBaseline = "middle";
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  ctx.strokeStyle = colors.surface;
  ctx.strokeText(name, x, y);
  ctx.fillStyle = look.theirs ? colors.ink2 : colors.ink;
  ctx.fillText(name, x, y);
}

/**
 * All boxes of some lanes that are in sight, the selected ones on top.
 *
 * @param isAsked Whether a review asks about the selected ones and those of others.
 */
export function drawBoxes(
  ctx: CanvasRenderingContext2D,
  field: Field,
  width: number,
  lanes: readonly Lane[],
  { selected, hovered, tags }: Pick<EditorState, "selected" | "hovered" | "tags">,
  areaOf: (segment: Segment) => Area,
  colors: Colors,
  isAsked = false,
): void {
  const { from, scale } = field.view;
  const until = from + width / scale;
  const last: (() => void)[] = [];
  // A model of sounds says when and not how high, so these reach from the bottom to the top.
  const full = lanes.flatMap((l) => l.segments.filter((s) => !s.band));
  full.sort((a, b) => a.start - b.start);
  const { rows } = stack(full);
  const lines = new Map(full.map((s, i) => [s, rows[i]]));
  for (const lane of lanes)
    for (const segment of lane.segments) {
      const area = areaOf(segment);
      if (area.end < from || area.start > until) continue;
      const isMeant = selected.has(segment.id) || (isAsked && lane.theirs);
      const look = {
        selected: isMeant,
        hovered: hovered === segment.id,
        open: isSuggestion(segment.label),
        theirs: lane.theirs,
        aside: isAsked && !isMeant && hovered !== segment.id,
      };
      const draw = () =>
        drawBox(
          ctx,
          field,
          width,
          area,
          tags.get(segment.id) ?? (segment.text || lane.name),
          lane.color,
          look,
          colors,
          lines.get(segment),
        );
      if (look.selected || look.hovered) last.push(draw);
      else draw();
    }
  for (const draw of last) draw();
}
