/** Draws the part of a recording that is on screen: time, sound, and the lanes of segments. */
import { clock } from "@/lib/format";
import { FAMILY, shortened, widthOf } from "../names";
import type { ObjectClass } from "../types";
import type { Parts } from "./parts";
import type { Peaks } from "./peaks";
import type { Sound } from "./samples";
import { type Range, type Segment, stack } from "./segments";
import type { TapeView } from "./tape";

export const RULER = 20;
export const SPECTRUM = 128; // where stretches are marked below it, and where boxes are on it:
export const TALL_SPECTRUM = 220;
export const LOW_SPECTRUM = 64; // the least, where several layers have to be in sight below it
export const ROW = 22;
export const TALL_ROW = 32; // for fingers
const FONT = `11px ${FAMILY}`;

/** Room at the left for the names of the lanes, and of channels, which have a button beside them. */
export const gutterFor = (
  classes: readonly ObjectClass[],
  hasChannels: boolean,
  deepest = 0,
): number =>
  (hasChannels ? 28 : 0) +
  widthOf(
    classes.map((c) => c.name),
    FONT,
    NAME + 10 + deepest * STEP,
    [120, 200],
  );
const PARTED = 6; // pixels from which parts of the same length have lines between them
const NAME = 32; // where a name begins
const STEP = 10; // pixels that what lies in something else stands further to the right

export interface Lane {
  name: string;
  /** Empty for the line above the segments of somebody else. */
  classId: string | null;
  /** How many others it lies in. */
  depth?: number;
  color: string;
  top: number;
  height: number;
  segments: readonly Segment[];
  rows: number[];
  /** Marked by the person or model that somebody compares with. */
  theirs: boolean;
}

export interface Colors {
  surface: string;
  sunken: string;
  line: string;
  ink: string;
  ink2: string;
  ink3: string;
  accent: string;
}

/**
 * One lane for each class, higher where segments of the class overlap. On a small screen all
 * classes are together in one lane, where only segments at the same time need more room.
 */
export function lanesOf(
  segments: readonly Segment[],
  classes: readonly ObjectClass[],
  shown: (classId: string, used: boolean) => boolean,
  top: number,
  {
    theirs = false,
    together = false,
    row = ROW,
    depthOf = (_: string) => 0,
  }: { theirs?: boolean; together?: boolean; row?: number; depthOf?: (id: string) => number } = {},
): Lane[] {
  const byClass = new Map<string, Segment[]>();
  for (const s of segments) {
    const list = byClass.get(s.label.class_id);
    if (list) list.push(s);
    else byClass.set(s.label.class_id, [s]);
  }
  const lanes: Lane[] = [];
  if (together) {
    const visible = segments.filter((s) => shown(s.label.class_id, true));
    const { rows, count } = stack(visible);
    return classes.map(({ id, name, color }) => {
      const at = visible.flatMap((s, i) => (s.label.class_id === id ? [i] : []));
      const [own, ownRows] = [at.map((i) => visible[i]!), at.map((i) => rows[i]!)];
      const height = count * TALL_ROW;
      return { name, classId: id, color, top, height, segments: own, rows: ownRows, theirs };
    });
  }
  for (const { id, name, color } of classes) {
    const own = byClass.get(id) ?? [];
    if (!shown(id, own.length > 0)) continue;
    const { rows, count } = stack(own);
    const height = count * row;
    lanes.push({
      name,
      classId: id,
      depth: depthOf(id),
      color,
      top,
      height,
      segments: own,
      rows,
      theirs,
    });
    top += height;
  }
  return lanes;
}

const STEPS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 1.5e4, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5,
  18e5, 36e5,
];

export function drawRuler(
  ctx: CanvasRenderingContext2D,
  view: TapeView,
  width: number,
  height: number,
  colors: Colors,
): void {
  const step = STEPS.find((s) => s * view.scale >= 76) ?? 36e5;
  const digits = step >= 1000 ? 0 : step >= 100 ? 1 : step >= 10 ? 2 : 3;
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  ctx.strokeStyle = colors.line;
  ctx.fillStyle = colors.ink3;
  ctx.lineWidth = 1;
  ctx.beginPath();
  const last = view.from + width / view.scale;
  for (let t = Math.ceil(view.from / step) * step; t <= last; t += step) {
    const x = Math.round((t - view.from) * view.scale) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.fillText(clock(t + 0.01, digits), x + 4, RULER / 2 + 0.5);
  }
  ctx.globalAlpha = 0.6;
  ctx.stroke();
  ctx.globalAlpha = 1;
}

/** Which parts of the same length the next class is for, and where the others begin. */
export function drawMarked(
  ctx: CanvasRenderingContext2D,
  { length, marked }: Parts,
  dragged: Range | null,
  view: TapeView,
  width: number,
  [top, bottom]: [number, number],
  colors: Colors,
): void {
  const x = (ms: number) => (ms - view.from) * view.scale;
  if (length * view.scale > PARTED) {
    ctx.fillStyle = colors.ink3;
    ctx.globalAlpha = 0.25;
    const until = view.from + width / view.scale - 1;
    for (let ms = view.from + length; ms < until; ms += length)
      ctx.fillRect(Math.round(x(ms)) - 0.5, top, 1, bottom - top);
  }
  const { start, end } = dragged ?? marked;
  ctx.fillStyle = colors.accent;
  ctx.globalAlpha = 0.07;
  ctx.fillRect(x(start), top, x(end) - x(start), bottom - top);
  ctx.globalAlpha = 1;
  for (const at of [x(start), x(end) - 2]) ctx.fillRect(at, top, 2, bottom - top);
}

/** The outline of the sound, one low and one high value for each pixel of the screen. */
export class Outline {
  private low = new Float32Array(0);
  private high = new Float32Array(0);

  read(
    peaks: Peaks | null,
    sound: Sound | null,
    view: TapeView,
    width: number,
    ratio: number,
  ): void {
    const columns = Math.ceil(width * ratio);
    if (this.low.length !== columns) {
      this.low = new Float32Array(columns);
      this.high = new Float32Array(columns);
    }
    const perColumn = 1 / view.scale / ratio;
    // Each has a factor of its own: the server has stretched the stored waveform already.
    if (peaks) peaks.columns(view.from, perColumn, this.low, this.high);
    else {
      this.low.fill(0);
      this.high.fill(0);
    }
    if (perColumn < 20) sound?.columns(view.from, perColumn, this.low, this.high);
  }

  /** Fills the part between two places on screen. */
  fill(
    ctx: CanvasRenderingContext2D,
    from: number,
    to: number,
    middle: number,
    half: number,
    ratio: number,
  ): void {
    const first = Math.max(0, Math.round(from * ratio));
    const last = Math.min(this.low.length, Math.max(first + 1, Math.round(to * ratio)));
    if (last <= first) return;
    const thin = 0.5 / half; // a line also where nothing is heard
    ctx.beginPath();
    ctx.moveTo(first / ratio, middle);
    for (let c = first; c < last; c++) {
      const y = middle - Math.max(this.high[c]!, thin) * half;
      ctx.lineTo(c / ratio, y);
      ctx.lineTo((c + 1) / ratio, y);
    }
    for (let c = last - 1; c >= first; c--) {
      const y = middle - Math.min(this.low[c]!, -thin) * half;
      ctx.lineTo((c + 1) / ratio, y);
      ctx.lineTo(c / ratio, y);
    }
    ctx.fill();
  }
}

const RTL =
  /^\P{L}*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

/** The first letter decides, as with dir="auto", but not one of a tag such as [laughter]. */
export const isFromRight = (text: string): boolean => RTL.test(text.replace(/\[[^\]]*\]/g, ""));

export interface BlockLook {
  selected: boolean;
  hovered: boolean;
  /** A suggestion that nobody checked. */
  open: boolean;
  theirs: boolean;
  /** It steps back behind what a review asks about. */
  aside?: boolean;
  /** A color when it lies in nothing, although it should. */
  lost?: string;
}

export function drawBlock(
  ctx: CanvasRenderingContext2D,
  view: TapeView,
  width: number,
  { start, end }: Range,
  text: string,
  color: string,
  top: number,
  height: number,
  look: BlockLook,
  colors: Colors,
): void {
  const x0 = Math.max(-6, (start - view.from) * view.scale);
  const x1 = Math.min(width + 6, (end - view.from) * view.scale);
  const w = Math.max(1.5, x1 - x0 - 1);
  const y = top + 2;
  const h = height - 4;
  ctx.fillStyle = color;
  if (look.lost) {
    ctx.fillStyle = look.lost;
    for (let x = Math.max(0, x0); x < Math.min(width, x0 + w); x += 6)
      ctx.fillRect(x, y + h, Math.min(3, x0 + w - x), 2);
    ctx.fillStyle = color;
  }
  if (w < 4) return ctx.fillRect(x0, y, w, h);
  const inset = look.selected ? 1 : 0.5;
  ctx.beginPath();
  ctx.roundRect(x0 + inset, y + inset, w - 2 * inset, h - 2 * inset, Math.min(5, w / 2 - inset));
  ctx.globalAlpha = look.selected ? 0.4 : look.hovered ? 0.34 : look.open ? 0.08 : 0.22;
  if (look.theirs) ctx.globalAlpha = 0.08;
  ctx.fill();
  ctx.globalAlpha = 1;
  if (look.selected || look.open || look.theirs) {
    ctx.strokeStyle = color;
    ctx.lineWidth = look.selected ? 2 : 1;
    if (look.open) ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (!text || w < 10) return;
  if (w < 24) {
    // A single sound is often that short. Its sign stands in the middle, if there is room.
    ctx.font = FONT;
    if (text.length > 4 || ctx.measureText(text).width > w - 2) return;
    ctx.fillStyle = look.theirs ? colors.ink2 : colors.ink;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillText(text, x0 + w / 2, y + h / 2 + 0.5);
    ctx.textAlign = "left";
    return;
  }
  ctx.save();
  ctx.clip();
  ctx.fillStyle = look.theirs ? colors.ink2 : colors.ink;
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  // Text begins at the right in some scripts, and signs in it are placed by its direction.
  const isRtl = isFromRight(text);
  ctx.direction = isRtl ? "rtl" : "ltr";
  ctx.textAlign = isRtl ? "right" : "left";
  // Longer texts than fit are cut anyway, and long strings are slow to draw.
  const x = isRtl ? Math.min(width, x1) - 8 : Math.max(0, x0) + 7;
  ctx.fillText(text.slice(0, Math.ceil(w / 3)), x, y + h / 2 + 0.5);
  ctx.restore();
}

/** A moment: a line with a knob that can be taken, and what it is called beside it. */
export function drawMoment(
  ctx: CanvasRenderingContext2D,
  x: number,
  text: string,
  color: string,
  top: number,
  height: number,
  look: BlockLook,
  colors: Colors,
): void {
  const [y, half] = [top + height / 2, look.selected ? 5 : 4];
  ctx.fillStyle = look.lost ?? color;
  ctx.globalAlpha = look.theirs ? 0.5 : 1;
  ctx.fillRect(x - 0.75, top + 1, 1.5, height - 2);
  ctx.beginPath();
  ctx.arc(x, y, half, 0, 2 * Math.PI);
  if (look.open) {
    ctx.fillStyle = colors.surface;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.fill();
    ctx.stroke();
  } else ctx.fill();
  if (look.hovered || look.selected) {
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  if (!text) return;
  ctx.fillStyle = look.theirs ? colors.ink2 : colors.ink;
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  ctx.fillText(text.slice(0, 40), x + half + 4, y + 0.5);
}

/** The names of the lanes, at the left of them. */
export function drawNames(
  ctx: CanvasRenderingContext2D,
  lanes: readonly Lane[],
  active: string | undefined,
  gutter: number,
  colors: Colors,
): void {
  ctx.textBaseline = "middle";
  ctx.font = FONT;
  for (const lane of lanes) {
    const y = lane.top + ROW / 2;
    const at = (lane.depth ?? 0) * STEP;
    if (lane.classId === null) {
      ctx.fillStyle = colors.ink2;
      ctx.fillText(lane.name, 16, y + 3);
      continue;
    }
    if (lane.theirs) {
      ctx.strokeStyle = lane.color;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(at + 16.75, y - 4.25, 7.5, 7.5);
    } else {
      ctx.fillStyle = lane.color;
      ctx.beginPath();
      ctx.roundRect(at + 16, y - 4.5, 9, 9, 3);
      ctx.fill();
    }
    ctx.fillStyle = lane.classId === active && !lane.theirs ? colors.ink : colors.ink3;
    ctx.fillText(shortened(ctx, lane.name, gutter - at - NAME - 8), at + NAME, y + 0.5);
  }
}
