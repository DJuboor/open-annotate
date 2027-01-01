/**
 * What is marked in a stack of slices. It is a track as in a video, where the frame is the slice.
 * A mask or an outline is there on each slice it is marked on, and on no other: what somebody drew,
 * what was filled in between, what was followed from there, and what a model made.
 */
import { toMask, toPolygon } from "../canvas/convert";
import { maskOf } from "../canvas/mask";
import type { Keyframe, Payloads, Track } from "../types";
import * as t from "../video/tracks";
import { shapesBetween } from "./between";

type Area = Payloads["mask"] | Payloads["polygon"];

/** Whether a slice needs no other one: somebody drew it, or a model that saw all of the scan. */
export const standsAlone = ({ computed }: Keyframe): boolean => !computed || computed === "model";

/** What is on each slice, without the slices on which there is nothing. */
export type Slices = Map<number, Keyframe>;

export const isArea = (shape: Keyframe["shape"]): shape is Area =>
  "counts" in shape || "rings" in shape;

/** Masks and outlines are marked slice by slice. A box moves evenly from one to the next. */
export const isFilled = (track: Track): boolean => isArea(track.keyframes[0]!.shape);

export function slicesOf(track: Track, count: number): Slices {
  const slices: Slices = new Map();
  const { keyframes } = track;
  const end = Math.min(track.end_frame ?? count - 1, count - 1);
  for (const [i, keyframe] of keyframes.entries()) {
    if (keyframe.hidden) continue;
    const next = keyframes[i + 1]?.frame ?? end + 1;
    slices.set(keyframe.frame, keyframe);
    // Files leave out what stays the same from one slice to the next.
    for (let n = keyframe.frame + 1; n < next; n++) slices.set(n, { ...keyframe, frame: n });
  }
  return slices;
}

/** The track with this on its slices, or null when there is nothing left. */
export function trackOf(slices: Slices): Track | null {
  const numbers = [...slices.keys()].sort((a, b) => a - b);
  if (!numbers.length) return null;
  const keyframes: Keyframe[] = [];
  for (const n of numbers) {
    const before = keyframes.at(-1);
    if (before && before.frame < n - 1)
      keyframes.push({ frame: before.frame + 1, shape: before.shape, hidden: true });
    keyframes.push(slices.get(n)!);
  }
  return { keyframes, end_frame: numbers.at(-1)! };
}

/** The next slice in this direction with something on it, or only with such a thing. */
function nearest(
  slices: Slices,
  from: number,
  way: 1 | -1,
  counts: (keyframe: Keyframe) => boolean = () => true,
): number | null {
  let best: number | null = null;
  for (const [n, keyframe] of slices)
    if ((n - from) * way > 0 && counts(keyframe) && (best === null || (best - n) * way > 0))
      best = n;
  return best;
}

const isPainted = ({ computed }: Keyframe): boolean => !computed;
export const paintedBefore = (slices: Slices, n: number) => nearest(slices, n, -1, isPainted);
export const paintedAfter = (slices: Slices, n: number) => nearest(slices, n, 1, isPainted);

/** Fills the slices between two, by the shapes on both. */
function fill(slices: Slices, from: number, to: number, width: number, height: number): void {
  const [a, b] = [slices.get(from)!, slices.get(to)!];
  const count = to - from - 1;
  if (count < 1 || !isArea(a.shape) || !isArea(b.shape)) return;
  const asMask = (shape: Area) =>
    "counts" in shape ? shape : toMask({ kind: "polygon", data: shape }, width, height);
  const [first, second] = [asMask(a.shape), asMask(b.shape)];
  if (!first || !second) return;
  for (const [i, pieces] of shapesBetween(first, second, count).entries()) {
    const mask = maskOf(pieces, width, height);
    const shape =
      mask && ("counts" in a.shape ? mask : toPolygon({ kind: "mask", data: mask }, 0.7));
    const frame = from + 1 + i;
    if (shape) slices.set(frame, { frame, shape, computed: "filled", attributes: a.attributes });
    else slices.delete(frame);
  }
}

/**
 * Somebody drew on a slice. What lies between it and the next slices that somebody drew is filled
 * in. What was followed stays, because it knows more than the shapes alone, and so does a slice
 * from which somebody took the label away.
 */
export function painted(
  track: Track,
  n: number,
  shape: Area,
  count: number,
  [width, height]: readonly [number, number],
): Track {
  const slices = slicesOf(track, count);
  const numbers = [...slices.keys()];
  const [first, last] = [Math.min(...numbers), Math.max(...numbers)];
  const attributes = slices.get(n)?.attributes ?? t.attributesAt(track, n);
  slices.set(n, { frame: n, shape, attributes });
  const isNew = n < first || n > last;
  const join = (way: 1 | -1) => {
    let to = nearest(slices, n, way);
    // In the middle of the label, an empty slice was emptied on purpose.
    if (to === null || (!isNew && to !== n + way)) return;
    // Up to what somebody drew, or to what was followed, which only needs a way to here.
    while (slices.get(to)?.computed === "filled") to += way;
    if (slices.has(to)) fill(slices, Math.min(n, to), Math.max(n, to), width, height);
  };
  join(-1);
  join(1);
  return trackOf(slices)!;
}

/** Takes the label away from a slice. */
export function without(track: Track, n: number, count: number): Track | null {
  const slices = slicesOf(track, count);
  slices.delete(n);
  // What was worked out from this slice alone has nothing to stand on any more.
  if (![...slices.values()].some(standsAlone)) return null;
  return trackOf(slices);
}

/** Forgets what somebody drew here. Between two others it is filled in again. */
export function unpainted(
  track: Track,
  n: number,
  count: number,
  [width, height]: readonly [number, number],
): Track | null {
  const slices = slicesOf(track, count);
  if (!slices.has(n) || slices.get(n)!.computed) return null;
  const [before, after] = [nearest(slices, n, -1, standsAlone), nearest(slices, n, 1, standsAlone)];
  slices.delete(n);
  if (before !== null && after !== null) fill(slices, before, after, width, height);
  else
    for (const way of [1, -1] as const) {
      // At an end, what was worked out from it goes too.
      if ((way > 0 ? after : before) !== null) continue;
      for (let i = n + way; slices.get(i)?.computed; i += way) slices.delete(i);
      const other = way > 0 ? before : after;
      if (other === null) continue;
      for (let i = n - way; i !== other && slices.get(i)?.computed; i -= way) slices.delete(i);
    }
  return trackOf(slices);
}

/** Nothing before this slice, or nothing after it. */
export function endedAt(track: Track, n: number, way: 1 | -1, count: number): Track | null {
  const slices = slicesOf(track, count);
  const before = slices.size;
  for (const frame of [...slices.keys()]) if ((frame - n) * way > 0) slices.delete(frame);
  return slices.size && slices.size < before ? trackOf(slices) : null;
}

/** Shapes that were followed, on slices where nobody drew. null: it ends there. */
export function withFollowed(
  track: Track,
  found: ReadonlyMap<number, Area | null>,
  count: number,
): Track | null {
  const slices = slicesOf(track, count);
  for (const [frame, shape] of found) {
    const now = slices.get(frame);
    if (now && standsAlone(now)) continue;
    if (shape)
      slices.set(frame, {
        frame,
        shape,
        computed: "followed",
        attributes: t.attributesAt(track, frame),
      });
    else slices.delete(frame);
  }
  return trackOf(slices);
}
