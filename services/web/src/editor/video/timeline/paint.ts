/** Draws the timeline. Only what is in sight is drawn, however long the video is. */

import { clock } from "@/lib/format";
import { cssColor } from "@/lib/theme";
import { isDark } from "../../canvas/draw";
import { FAMILY, shortened } from "../../names";
import type { EditorState } from "../../session";
import { isSuggestion, type Track } from "../../types";
import { endFrame, followedIn, isDrawn, type Part, partsOf, startFrame } from "../tracks";
import { NAMES, ROW, type Row, RULER, START, ticks, WAVE } from "./rows";

/** Everything that is drawn, as it is now. */
export interface Scene {
  width: number;
  height: number;
  ratio: number;
  /** Where the content is scrolled to. */
  left: number;
  top: number;
  /** Pixels for one frame. */
  scale: number;
  fps: number;
  count: number;
  /** The frame on screen. */
  frame: number;
  rows: Row[];
  peaks: Int8Array | null;
  state: EditorState;
  /** The keyframe or edge under the pointer or being dragged. */
  hot: { id: string; frame: number } | null;
  /** A moment that is being marked. */
  moment: { class_id: string; from: number; to: number } | null;
  colors: Colors;
}

const NAMES_OF_COLORS = ["surface", "sunken", "line", "ink", "ink-2", "ink-3", "accent"] as const;
export type Colors = Record<(typeof NAMES_OF_COLORS)[number], string>;
export const readColors = (): Colors =>
  Object.fromEntries(NAMES_OF_COLORS.map((name) => [name, cssColor(name)])) as Colors;

export const headOf = (peaks: Int8Array | null): number => RULER + (peaks ? WAVE : 0);

interface Known {
  last: number;
  parts: Part[];
  followed: [number, number][];
}
const parts = new WeakMap<Track, Known>();
function knownParts(track: Track, last: number): Known {
  let known = parts.get(track);
  if (known?.last !== last) {
    known = { last, parts: partsOf(track, last), followed: followedIn(track, last) };
    parts.set(track, known);
  }
  return known;
}

export function paint(ctx: CanvasRenderingContext2D, scene: Scene): void {
  const { width, height, ratio, colors, rows, top, peaks } = scene;
  const x = (frame: number) => START + frame * scene.scale - scene.left;
  const head = headOf(peaks);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.fillStyle = colors.surface;
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = "middle";

  const first = Math.max(0, Math.floor(top / ROW));
  const last = Math.min(rows.length, Math.ceil((top + height - head) / ROW));
  ctx.save();
  ctx.beginPath();
  ctx.rect(NAMES, head, width - NAMES, height - head);
  ctx.clip();
  const end = Math.min(width, x(scene.count));
  // Behind the end of the video there is nothing.
  ctx.fillStyle = colors.sunken;
  ctx.fillRect(end, head, width - end, height);
  for (let i = first; i < last; i++) {
    const row = rows[i]!;
    const y = head + i * ROW - top;
    const chosen = row.type === "track" && scene.state.selected.has(row.label.id);
    if (chosen || (row.type === "track" && scene.state.hovered === row.label.id)) {
      ctx.fillStyle = chosen ? colors.accent : colors.ink;
      ctx.globalAlpha = chosen ? 0.09 : 0.04;
      ctx.fillRect(NAMES, y, end - NAMES, ROW);
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = colors.line;
    ctx.fillRect(NAMES, y + ROW - 1, end - NAMES, 1);
    if (row.type === "track") drawTrack(ctx, scene, row, x, y + ROW / 2 - 0.5);
    else drawMoments(ctx, scene, row, x, y);
  }
  ctx.restore();
  drawHead(ctx, scene, x, end);
  drawNames(ctx, scene, first, last, head);
  drawPlayhead(ctx, scene, x);
}

const DIAMOND = 4.5;

function drawTrack(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  { label, color, number }: Extract<Row, { type: "track" }>,
  x: (frame: number) => number,
  y: number,
): void {
  const { state, scale, width, hot, colors } = scene;
  const ghost = number === null;
  const off = state.hidden.has(label.id) || state.hidden.has(label.class_id);
  const suggested = isSuggestion(label);
  const chosen = state.selected.has(label.id);
  ctx.globalAlpha = off ? 0.3 : 1;
  ctx.fillStyle = ctx.strokeStyle = color;
  const { parts, followed } = knownParts(label.data, scene.count - 1);
  for (const { from, to, hidden } of parts) {
    const [left, right] = [x(from), x(to + 1)];
    if (right < NAMES || left > width) continue;
    const [a, b] = [Math.max(left, NAMES - 4), Math.min(Math.max(right, left + 2), width + 4)];
    ctx.setLineDash(hidden ? [2, 3] : ghost ? [1.5, 2.5] : suggested ? [4, 3] : []);
    ctx.lineWidth = 1;
    if (hidden) {
      ctx.beginPath();
      ctx.moveTo(a, y);
      ctx.lineTo(b, y);
      ctx.stroke();
      continue;
    }
    ctx.beginPath();
    ctx.roundRect(a + 0.5, y - 4.5, Math.max(1, b - a - 1), 9, 2);
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha = alpha * (ghost ? 0.08 : chosen ? 0.5 : 0.28);
    ctx.fill();
    ctx.globalAlpha = alpha;
    ctx.stroke();
    // Nobody drew these, so they are lighter.
    ctx.save();
    ctx.clip();
    ctx.globalAlpha = alpha * (document.documentElement.dataset.theme === "dark" ? 0.5 : 0.62);
    ctx.fillStyle = colors.surface;
    for (const [first, last] of followed)
      if (first <= to && last >= from) ctx.fillRect(x(first), y - 4, (last + 1 - first) * scale, 8);
    ctx.restore();
  }
  ctx.setLineDash([]);
  if (ghost) {
    ctx.globalAlpha = 1;
    return;
  }
  // Keyframes. Where they are closer than they are wide, some stand for all.
  const { keyframes } = label.data;
  let drawn = -Infinity;
  ctx.fillStyle = color;
  for (let i = firstAfter(keyframes, (NAMES - x(0)) / scale - 1); i < keyframes.length; i++) {
    const keyframe = keyframes[i]!;
    const at = x(keyframe.frame + 0.5);
    if (at > width) break;
    if (isDrawn(keyframe) || keyframe.hidden || at - drawn < 4) continue;
    drawn = at;
    ctx.fillRect(Math.round(at) - 0.5, y - 1.5, 1, 3);
  }
  drawn = -Infinity;
  for (let i = firstAfter(keyframes, (NAMES - x(0)) / scale - 1); i < keyframes.length; i++) {
    const keyframe = keyframes[i]!;
    const { frame, hidden } = keyframe;
    const at = x(frame + 0.5);
    if (at > width + DIAMOND) break;
    if (!isDrawn(keyframe)) continue;
    const isHot = hot?.id === label.id && hot.frame === frame;
    if (at - drawn < 3 && !isHot) continue;
    drawn = at;
    const r = isHot ? DIAMOND + 1.5 : DIAMOND;
    ctx.beginPath();
    ctx.moveTo(at, y - r);
    ctx.lineTo(at + r, y);
    ctx.lineTo(at, y + r);
    ctx.lineTo(at - r, y);
    ctx.closePath();
    ctx.fillStyle = hidden ? colors.surface : color;
    ctx.strokeStyle = isHot ? colors.accent : hidden ? color : colors.surface;
    ctx.lineWidth = isHot ? 2 : 1;
    ctx.fill();
    ctx.stroke();
  }
  const end = label.data.end_frame;
  if (end != null) {
    const at = x(end + 1);
    ctx.fillStyle = hot?.id === label.id && hot.frame === -1 ? colors.accent : color;
    if (at > NAMES && at < width) ctx.fillRect(at - 2, y - 7, 2, 14);
  }
  ctx.globalAlpha = 1;
}

function firstAfter(keyframes: Track["keyframes"], frame: number): number {
  let [low, high] = [0, keyframes.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (keyframes[middle]!.frame < frame) low = middle + 1;
    else high = middle;
  }
  return low;
}

function drawMoments(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  { owner, moments, linked, first, ghost }: Extract<Row, { type: "moments" }>,
  x: (frame: number) => number,
  y: number,
): void {
  const { fps, state, width, moment, colors, hot } = scene;
  ctx.font = `500 11px ${FAMILY}`;
  for (const [n, label] of moments.entries()) {
    const [left, right] = [
      x(startFrame(label.data.start_ms, fps)),
      x(endFrame(label.data.end_ms, fps) + 1),
    ];
    if (right < NAMES || left > width) continue;
    const chosen = state.selected.has(label.id);
    const off = state.hidden.has(label.id) || state.hidden.has(label.class_id);
    ctx.beginPath();
    ctx.roundRect(left, y + 3, Math.max(2, right - left), ROW - 7, 3);
    ctx.fillStyle = ctx.strokeStyle = owner.color;
    ctx.globalAlpha = ghost ? 0.1 : off ? 0.25 : chosen || state.hovered === label.id ? 1 : 0.75;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (ghost || chosen) {
      ctx.setLineDash(ghost ? [1.5, 2.5] : []);
      ctx.strokeStyle = ghost ? owner.color : colors.ink;
      ctx.lineWidth = ghost ? 1 : 1.5;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (hot?.id === label.id) {
      ctx.fillStyle = colors.accent;
      ctx.fillRect(hot.frame === -1 ? right - 3 : left, y + 2, 3, ROW - 5);
    }
    const start = Math.max(left, NAMES);
    const words = label.data.text || wordsOf(label.attributes, owner);
    const text = [linked.get(label.id), words].filter(Boolean).join(" · ");
    if (text && !ghost && right - start > 34) {
      ctx.fillStyle = isDark(owner.color) ? "#fff" : "#111";
      ctx.fillText(shortened(ctx, text, right - start - 12), start + 6, y + ROW / 2);
    } else if (text && !ghost) {
      // A short moment has room only beside it, up to the next one.
      const next = moments[n + 1];
      const room = (next ? x(startFrame(next.data.start_ms, fps)) : width) - right - 12;
      ctx.fillStyle = colors.ink;
      if (room > 34)
        ctx.fillText(shortened(ctx, text, room), Math.max(right, NAMES) + 6, y + ROW / 2);
    }
  }
  if (first && !ghost && moment?.class_id === owner.id) {
    const [a, b] = [Math.min(moment.from, moment.to), Math.max(moment.from, moment.to) + 1];
    ctx.fillStyle = ctx.strokeStyle = owner.color;
    ctx.globalAlpha = 0.35;
    ctx.fillRect(x(a), y + 3, x(b) - x(a), ROW - 7);
    ctx.globalAlpha = 1;
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1;
    ctx.strokeRect(x(a), y + 3, x(b) - x(a), ROW - 7);
    ctx.setLineDash([]);
  }
}

/** What somebody wrote, or else the first option they chose. It tells moments apart best. */
function wordsOf(
  values: Readonly<Record<string, unknown>>,
  owner: Extract<Row, { type: "moments" }>["owner"],
): string {
  const filled = owner.attributes?.filter(({ id }) => values[id]) ?? [];
  const written = filled.find(({ type }) => type === "text");
  if (written) return String(values[written.id]);
  const chosen = filled.find(({ type }) => type === "select");
  return chosen?.options?.find((o) => o.id === values[chosen.id])?.name ?? "";
}

/** The ruler and the waveform, which stay where they are while the rows scroll. */
function drawHead(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  x: (frame: number) => number,
  end: number,
): void {
  const { width, scale, fps, count, colors, peaks, left } = scene;
  ctx.save();
  ctx.beginPath();
  ctx.rect(NAMES, 0, width, headOf(peaks));
  ctx.clip();
  ctx.fillStyle = colors.surface;
  ctx.fillRect(NAMES, 0, width, headOf(peaks));
  ctx.fillStyle = colors.sunken;
  ctx.fillRect(end, 0, width, headOf(peaks));
  const { major, minor } = ticks(scale, fps, 104);
  const digits = major < fps ? 2 : 0;
  ctx.font = `11px ${FAMILY}`;
  const from = Math.floor(left / scale / minor);
  for (let i = Math.max(0, from); i * minor < count; i++) {
    const frame = Math.ceil(i * minor - 1e-6);
    const at = Math.round(x(frame)) + 0.5;
    if (at > width) break;
    const share = (i * minor) / major;
    const labeled = Math.abs(share - Math.round(share)) < 1e-6;
    ctx.fillStyle = labeled ? colors["ink-3"] : colors.line;
    ctx.fillRect(at - 0.5, labeled ? 4 : RULER - 7, 1, labeled ? RULER - 5 : 6);
    if (!labeled) continue;
    const time = clock((frame * 1000) / fps + 0.001, digits);
    ctx.fillStyle = colors["ink-2"];
    ctx.fillText(time, at + 4, RULER / 2 - 2);
    ctx.fillStyle = colors["ink-3"];
    ctx.fillText(`${frame}`, at + 9 + ctx.measureText(time).width, RULER / 2 - 2);
  }
  if (peaks) drawWave(ctx, scene, peaks);
  ctx.fillStyle = colors.line;
  ctx.fillRect(NAMES, RULER - 1, width, 1);
  ctx.fillRect(NAMES, headOf(peaks) - 1, width, 1);
  ctx.restore();
}

function drawWave(ctx: CanvasRenderingContext2D, scene: Scene, peaks: Int8Array): void {
  const { width, scale, fps, left, colors } = scene;
  const middle = RULER + WAVE / 2;
  const perPixel = 100 / fps / scale; // values, of which there are 100 a second
  ctx.beginPath();
  for (let px = NAMES; px < width; px++) {
    const from = Math.floor(((px - START + left) * perPixel) / 2) * 2;
    if (from < 0) continue;
    if (from >= peaks.length) break;
    const to = Math.max(from + 2, Math.floor(((px + 1 - START + left) * perPixel) / 2) * 2);
    let [low, high] = [127, -128];
    // Over hours one pixel stands for thousands of values, and a part of them is enough.
    const step = Math.max(2, Math.floor((to - from) / 64) * 2);
    for (let i = from; i < to && i < peaks.length; i += step) {
      low = Math.min(low, peaks[i]!);
      high = Math.max(high, peaks[i + 1]!);
    }
    const unit = (WAVE / 2 - 3) / 128;
    ctx.rect(px, middle - high * unit - 0.5, 1, (high - low) * unit + 1);
  }
  ctx.fillStyle = colors["ink-3"];
  ctx.fill();
}

function drawNames(
  ctx: CanvasRenderingContext2D,
  { rows, top, height, state, colors, peaks }: Scene,
  first: number,
  last: number,
  head: number,
): void {
  ctx.fillStyle = colors.surface;
  ctx.fillRect(0, 0, NAMES, height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, head, NAMES - 1, height - head);
  ctx.clip();
  for (let i = first; i < last; i++) {
    const row = rows[i]!;
    const y = head + i * ROW - top;
    const middle = y + ROW / 2;
    const ghost = row.type === "track" ? row.number === null : row.ghost;
    const id = row.type === "track" ? row.label.id : "";
    if (state.selected.has(id) || state.hovered === id) {
      ctx.fillStyle = state.selected.has(id) ? colors.accent : colors.ink;
      ctx.globalAlpha = state.selected.has(id) ? 0.12 : 0.05;
      ctx.fillRect(0, y, NAMES, ROW);
      ctx.globalAlpha = 1;
    }
    if (row.type === "moments" && !row.first) continue;
    const color = row.type === "track" ? row.color : row.owner.color;
    const off =
      state.hidden.has(id) ||
      state.hidden.has(row.type === "track" ? row.label.class_id : row.owner.id);
    ctx.globalAlpha = off ? 0.35 : 1;
    ctx.beginPath();
    ctx.roundRect(12, middle - 5, 10, 10, 2.5);
    ctx.fillStyle = ctx.strokeStyle = color;
    if (ghost) {
      ctx.lineWidth = 1;
      ctx.setLineDash([1.5, 2]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else ctx.fill();
    ctx.font = `12px ${FAMILY}`;
    ctx.fillStyle = ghost ? colors["ink-3"] : colors.ink;
    const number = row.type === "track" && row.number !== null ? ` ${row.number}` : "";
    const room = NAMES - 36 - ctx.measureText(number).width;
    const name = shortened(ctx, row.type === "track" ? row.name : row.owner.name, room);
    ctx.fillText(name, 29, middle);
    ctx.fillStyle = colors["ink-3"];
    ctx.fillText(number, 29 + ctx.measureText(name).width, middle);
    ctx.globalAlpha = 1;
  }
  ctx.restore();
  ctx.fillStyle = colors.line;
  ctx.fillRect(NAMES - 1, 0, 1, height);
  ctx.fillRect(0, head - 1, NAMES, 1);
  if (peaks) {
    ctx.font = `12px ${FAMILY}`;
    ctx.fillStyle = colors["ink-3"];
    ctx.fillText("Sound", 29, RULER + WAVE / 2);
  }
}

/** The frame on screen: a band as wide as the frame, and a line that can be seen from far. */
function drawPlayhead(
  ctx: CanvasRenderingContext2D,
  { frame, scale, height, width, colors }: Scene,
  x: (frame: number) => number,
): void {
  if (frame < 0) return;
  const left = x(frame);
  const middle = left + scale / 2;
  if (middle < NAMES - 1 || middle > width) return;
  ctx.fillStyle = colors.accent;
  if (scale > 3) {
    ctx.globalAlpha = 0.14;
    ctx.fillRect(Math.max(NAMES, left), RULER, scale, height);
    ctx.globalAlpha = 1;
  }
  ctx.fillRect(middle - 0.75, 6, 1.5, height);
  ctx.beginPath();
  ctx.roundRect(middle - 5, 2, 10, 11, 3);
  ctx.fill();
}
