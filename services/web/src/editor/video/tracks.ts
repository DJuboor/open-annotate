/**
 * Tracks: objects followed through a video, as plain data in and plain data out.
 *
 * Positions between keyframes are worked out here and on the server (`shape_at` in geometry.py),
 * and both must give the same numbers. tracks.test.ts compares them.
 */
import type { Point } from "../canvas/geometry";
import type { Keyframe, Payloads, Track } from "../types";

type Values = Readonly<Record<string, unknown>>;
type Box = Payloads["bbox"];
export type TrackShape = Keyframe["shape"];

/** Index of the keyframe that decides what a track looks like at a frame; -1 before the first. */
export function indexAt({ keyframes }: Track, frame: number): number {
  let low = 0;
  let high = keyframes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (keyframes[middle]!.frame <= frame) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** Where the object is at a frame, or null while it is out of view. */
export function shapeAt(track: Track, frame: number): TrackShape | null {
  const at = indexAt(track, frame);
  const before = track.keyframes[at];
  const after = track.keyframes[at + 1];
  if (!before || before.hidden || (track.end_frame != null && frame > track.end_frame)) return null;
  if (!after || after.hidden || before.frame === frame) return before.shape;
  const share = (frame - before.frame) / (after.frame - before.frame);
  return between(before.shape, after.shape, share);
}

function between(a: TrackShape, b: TrackShape, share: number): TrackShape {
  const mix = (p: number, q: number) => p + (q - p) * share;
  const mixed = (p: Point, q: Point): Point => [mix(p[0], q[0]), mix(p[1], q[1])];
  const turned = (p = 0, q = 0) => {
    const turn = (q - p + 180) % 360;
    return p + (turn - (turn < 0 ? -180 : 180)) * share; // the short way round
  };
  if ("center" in a) {
    const to = b as Payloads["cuboid"];
    const each = (p: number[] = [], q: number[] = [], how: (p?: number, q?: number) => number) =>
      [0, 1, 2].map((i) => how(p[i], q[i])) as Payloads["cuboid"]["center"];
    const center = each(a.center, to.center, (p, q) => mix(p!, q!));
    return { ...a, center, rotation: each(a.rotation, to.rotation, turned) };
  }
  if ("w" in a) {
    const to = b as Box;
    const r = turned(a.r, to.r);
    return { x: mix(a.x, to.x), y: mix(a.y, to.y), w: mix(a.w, to.w), h: mix(a.h, to.h), r };
  }
  if (!movesTo(a, b)) return a;
  if ("rings" in a) {
    const { rings } = b as Payloads["polygon"];
    return {
      rings: a.rings.map((ring, i) => ring.map((p, j) => mixed(p as Point, rings[i]![j] as Point))),
    };
  }
  if ("counts" in a) return a;
  if (Array.isArray(a.points)) {
    const { points } = b as Payloads["polyline"];
    return { points: a.points.map((p, i) => mixed(p as Point, points[i] as Point)) };
  }
  const { points } = b as Payloads["keypoints"];
  return {
    points: Object.fromEntries(
      Object.entries(a.points as Payloads["keypoints"]["points"]).map(([id, joint]) => {
        const next = points[id];
        return [id, next ? [mix(joint[0], next[0]), mix(joint[1], next[1]), joint[2]] : joint];
      }),
    ),
  };
}

/** Whether a shape moves evenly to the next one. If not, it stays until then and jumps. */
export function movesTo(a: TrackShape, b: TrackShape): boolean {
  if ("w" in a || "center" in a) return true;
  if ("rings" in a) {
    const { rings } = b as Payloads["polygon"];
    return (
      a.rings.length === rings.length && a.rings.every((r, i) => r.length === rings[i]!.length)
    );
  }
  if ("counts" in a) return false;
  return Array.isArray(a.points)
    ? a.points.length === (b as Payloads["polyline"]).points.length
    : true;
}

/** The attributes that may change along the track, as they are at a frame. */
export const attributesAt = (track: Track, frame: number): Values =>
  track.keyframes[Math.max(0, indexAt(track, frame))]!.attributes ?? {};

export const firstFrame = (track: Track): number => track.keyframes[0]!.frame;
export const isKeyframe = (track: Track, frame: number): boolean =>
  track.keyframes[indexAt(track, frame)]?.frame === frame;

/** Whether a person said where the object is at a keyframe, and no model. */
export const isDrawn = (keyframe: Keyframe): boolean => !keyframe.computed;

/** The stretches in which the object was followed, and nobody drew it. Both ends are inclusive. */
export function followedIn({ keyframes, end_frame }: Track, lastFrame: number): [number, number][] {
  const found: [number, number][] = [];
  keyframes.forEach((keyframe, i) => {
    const next = keyframes[i + 1];
    if (isDrawn(keyframe) && (!next || isDrawn(next))) return;
    const to = next ? next.frame - 1 : (end_frame ?? lastFrame);
    const last = found.at(-1);
    if (last?.[1] === keyframe.frame - 1) last[1] = to;
    else found.push([keyframe.frame, to]);
  });
  return found;
}

/** Where people want to look at a track: what they drew, and where something changes by itself. */
export const stopsIn = ({ keyframes }: Track): number[] =>
  keyframes.flatMap((keyframe, i) => {
    const before = keyframes[i - 1];
    const isOther =
      !before ||
      !before.hidden !== !keyframe.hidden ||
      JSON.stringify(before.attributes ?? {}) !== JSON.stringify(keyframe.attributes ?? {});
    return isDrawn(keyframe) || isOther ? [keyframe.frame] : [];
  });

export interface Part {
  from: number;
  /** Inclusive. */
  to: number;
  hidden: boolean;
}

/** The parts of a track in which the object is in view, and those in which it is not. */
export function partsOf(track: Track, lastFrame: number): Part[] {
  const parts: Part[] = [];
  const end = track.end_frame ?? lastFrame;
  track.keyframes.forEach(({ frame, hidden = false }, i) => {
    const to = Math.max(frame, (track.keyframes[i + 1]?.frame ?? end + 1) - 1);
    const last = parts.at(-1);
    if (last?.hidden === hidden) last.to = to;
    else parts.push({ from: frame, to, hidden });
  });
  return parts;
}

/** Hundredths of a pixel are enough, also for what was worked out. Cuboids are in meters. */
export function tidy<T extends TrackShape>(shape: T): T {
  if ("counts" in shape || "center" in shape) return shape;
  const neat = (value: unknown): unknown =>
    typeof value === "number"
      ? Math.round(value * 100) / 100
      : Array.isArray(value)
        ? value.map(neat)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, neat(v)]))
          : value;
  const done = neat(shape) as T;
  if (!("w" in done)) return done;
  const { r = 0, ...rest } = done;
  const angle = ((r % 360) + 360) % 360;
  return (angle ? { ...rest, r: Math.round(angle * 100) / 100 } : rest) as T;
}

/** A new track that starts here and goes on to the end of the video. */
export const trackFrom = (frame: number, shape: TrackShape, attributes: Values = {}): Track => ({
  keyframes: [{ frame, shape, hidden: false, attributes }],
  end_frame: null,
});

/**
 * The track with a keyframe here. What is not given stays as it was at this frame. Whoever gives a
 * place, or hides it, draws the keyframe. Otherwise it was followed when those beside it were.
 */
export function withKeyframe(track: Track, frame: number, part: Partial<Keyframe> = {}): Track {
  const at = indexAt(track, frame);
  const current = track.keyframes[at];
  const exists = current?.frame === frame;
  const near = current ?? track.keyframes[0]!;
  const base: Keyframe = exists
    ? near
    : {
        frame,
        shape: part.shape ?? tidy(shapeAt(track, frame) ?? near.shape),
        hidden: near.hidden ?? false,
        attributes: near.attributes ?? {},
        computed: near.computed,
      };
  const { computed = exists ? null : track.keyframes[at + 1]?.computed, ...rest } = base;
  const isPlaced = part.shape !== undefined || part.hidden !== undefined;
  const made: Keyframe = {
    ...rest,
    ...(computed && !isPlaced && { computed }),
    ...part,
    ...(part.shape && { shape: tidy(part.shape) }),
  };
  const keyframes = track.keyframes.toSpliced(exists ? at : at + 1, exists ? 1 : 0, made);
  const end = track.end_frame;
  return { keyframes, end_frame: end == null ? null : Math.max(end, frame) };
}

/** Keeps where the object is at a frame, before what comes after it changes. */
function pinned(track: Track, frame: number): Track {
  const at = indexAt(track, frame);
  const before = track.keyframes[at];
  const after = track.keyframes[at + 1];
  const moves =
    before && after && !before.hidden && !after.hidden && movesTo(before.shape, after.shape);
  return moves && before.frame !== frame ? withKeyframe(track, frame) : track;
}

/** Out of view from this frame to the next keyframe. */
export function hideFrom(track: Track, frame: number): Track | null {
  const shape = shapeAt(track, frame);
  if (!shape || frame <= firstFrame(track)) return null;
  return withKeyframe(pinned(track, frame - 1), frame, { shape, hidden: true });
}

/**
 * In view again from this frame, on the way from where it was seen last to where it is seen next.
 * Works also before and after the track.
 */
export function showFrom(track: Track, frame: number): Track | null {
  if (shapeAt(track, frame)) return null;
  const { keyframes, end_frame: end } = track;
  const at = indexAt(track, frame);
  const seen = keyframes.slice(0, at + 1).findLast((k) => !k.hidden) ?? keyframes[0]!;
  let open = track;
  if (end != null && frame > end) {
    open = { ...track, end_frame: null };
    if (frame > end + 1 && !keyframes[at]?.hidden)
      open = withKeyframe(open, end + 1, { hidden: true, computed: keyframes[at]?.computed });
  }
  const next = keyframes.slice(at + 1).find((k) => !k.hidden);
  const shape = next ? shapeAt({ keyframes: [seen, next], end_frame: null }, frame) : seen.shape;
  return withKeyframe(open, frame, { shape: shape ?? seen.shape, hidden: false });
}

/** This frame is the last one with the object. Later keyframes go. */
export function endAt(track: Track, frame: number): Track | null {
  if (frame < firstFrame(track)) return null;
  // Where it was followed, this frame says that a person ended it.
  const isSaid = !track.keyframes.every(isDrawn) && shapeAt(track, frame) !== null;
  const whole = isSaid ? withKeyframe(track, frame, { hidden: false }) : pinned(track, frame);
  const keyframes = whole.keyframes.filter((k) => k.frame <= frame);
  let end = frame;
  while (keyframes.length > 1 && keyframes.at(-1)!.hidden) end = keyframes.pop()!.frame - 1;
  return end === track.end_frame && keyframes.length === track.keyframes.length
    ? null
    : { keyframes, end_frame: end };
}

export const toTheEnd = (track: Track): Track | null =>
  track.end_frame == null ? null : { ...track, end_frame: null };

export function withoutKeyframe(track: Track, frame: number): Track | null {
  const at = indexAt(track, frame);
  if (track.keyframes[at]?.frame !== frame) return null;
  const keyframes = track.keyframes.toSpliced(at, 1);
  while (keyframes[0]?.hidden) keyframes.shift();
  return keyframes.length ? { ...track, keyframes } : null;
}

/** From and to where a keyframe can move without passing another one that is drawn, or the end. */
export function roomOf(track: Track, index: number, lastFrame: number): [number, number] {
  const before = track.keyframes.slice(0, index).findLast(isDrawn);
  const after = track.keyframes.slice(index + 1).find(isDrawn);
  return [before ? before.frame + 1 : 0, after ? after.frame - 1 : (track.end_frame ?? lastFrame)];
}

/** What was followed on the way there goes, because the object is somewhere else now. */
export function moveKeyframe(track: Track, index: number, frame: number): Track {
  const moved = track.keyframes[index]!;
  const isPassed = (k: Keyframe) => (k.frame - moved.frame) * (k.frame - frame) <= 0;
  const before = track.keyframes.slice(0, index).filter((k) => !isPassed(k));
  const after = track.keyframes.slice(index + 1).filter((k) => !isPassed(k));
  return { ...track, keyframes: [...before, { ...moved, frame }, ...after] };
}

/** Two tracks: what was before this frame, and what is from here on. */
export function splitAt(track: Track, frame: number): [Track, Track] | null {
  const before = endAt(track, frame - 1) ?? track;
  if (frame <= firstFrame(track) || (track.end_frame != null && frame > track.end_frame))
    return null;
  const whole = shapeAt(track, frame) ? withKeyframe(track, frame) : track;
  const keyframes = whole.keyframes.filter((k) => k.frame >= frame);
  while (keyframes[0]?.hidden) keyframes.shift();
  if (!keyframes[0]) return null;
  // The second part has to begin with what a person said, like any track.
  const { computed: _, ...first } = keyframes[0];
  return [before, { ...track, keyframes: [first, ...keyframes.slice(1)] }];
}

/** One track from two. While both exist, the later one counts; between them it is out of view. */
export function joined(a: Track, b: Track): Track {
  const [first, second] = firstFrame(a) <= firstFrame(b) ? [a, b] : [b, a];
  const start = firstFrame(second);
  const last = first.keyframes.at(-1)!;
  let head = first;
  if (last.frame >= start) {
    head = start > firstFrame(first) ? (endAt(first, start - 1) ?? first) : first;
    head = { ...head, keyframes: head.keyframes.filter((k) => k.frame < start) };
  } else if (first.end_frame != null) {
    const end = Math.min(first.end_frame, start - 1);
    if (end > last.frame && !last.hidden) head = withKeyframe(first, end);
    if (end < start - 1)
      head = withKeyframe({ ...head, end_frame: null }, end + 1, { hidden: true });
  }
  return { ...second, keyframes: [...head.keyframes, ...second.keyframes] };
}

/** Changes a value from this frame on, up to where it changes the next time. */
export function withAttribute(track: Track, frame: number, id: string, value: unknown): Track {
  const whole = isKeyframe(track, frame) ? track : withKeyframe(track, frame);
  const at = indexAt(whole, frame);
  const same = (k: Keyframe) => JSON.stringify(k.attributes?.[id]);
  const old = same(whole.keyframes[at]!);
  let changing = true;
  const keyframes = whole.keyframes.map((keyframe, i) => {
    if (i < at) return keyframe;
    changing &&= same(keyframe) === old;
    if (!changing) return keyframe;
    const { [id]: _, ...rest } = keyframe.attributes ?? {};
    return { ...keyframe, attributes: value === undefined ? rest : { ...rest, [id]: value } };
  });
  return { ...whole, keyframes };
}

// --- Tracks with a keyframe in almost every frame --------------------------------------------

/** Moves a shape by a share of the way from one shape to another. */
function shifted(shape: TrackShape, from: TrackShape, to: TrackShape, share: number): TrackShape {
  if (!movesTo(from, to) || !movesTo(shape, from)) return shape;
  const walk = (value: unknown, a: unknown, b: unknown, key = ""): unknown => {
    if (typeof value === "number") {
      if (typeof a !== "number" || typeof b !== "number") return value;
      const turns = key === "r" || key === "rotation";
      return value + (turns ? ((((b - a + 180) % 360) + 360) % 360) - 180 : b - a) * share;
    }
    if (Array.isArray(value)) {
      const [p, q] = [a, b] as [unknown[] | undefined, unknown[] | undefined];
      // Joints are [x, y, how well it can be seen].
      return value.map((v, i) => (key === "joint" && i > 1 ? v : walk(v, p?.[i], q?.[i], key)));
    }
    if (!value || typeof value !== "object") return value;
    const [p, q] = [a, b] as [
      Record<string, unknown> | undefined,
      Record<string, unknown> | undefined,
    ];
    const inside = key === "points" ? "joint" : undefined;
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, walk(v, p?.[k], q?.[k], inside ?? k)]),
    );
  };
  const made = walk(shape, from, to) as TrackShape;
  if (!("w" in made)) return tidy(made);
  return tidy({ ...made, w: Math.max(1, made.w), h: Math.max(1, made.h) });
}

/** The place of an object was corrected in one frame of a track. */
export interface Correction {
  frame: number;
  from: TrackShape;
  to: TrackShape;
}

/** What one change of a track corrected, or null when it did something else. */
export function correctionIn(before: Track, after: Track): Correction | null {
  const added = after.keyframes.length - before.keyframes.length;
  if (added < 0 || added > 1) return null;
  const old = new Map(before.keyframes.map((k) => [k.frame, k]));
  const same = (a: Keyframe, b: Keyframe | undefined) =>
    a === b || (!!b && JSON.stringify(a.shape) === JSON.stringify(b.shape));
  const changed = after.keyframes.filter((k) => !same(k, old.get(k.frame)));
  const [only] = changed;
  if (changed.length !== 1 || !only || only.hidden) return null;
  const from = shapeAt(before, only.frame);
  return from && { frame: only.frame, from, to: only.shape };
}

/**
 * Moves the keyframes around a correction along with it, less and less the further they are away.
 *
 * @param reach How far that goes, in frames, when no frame that was corrected before is near.
 * @param kept Frames that somebody corrected. They stay, and everything up to them is moved.
 */
export function movedAround(
  track: Track,
  { frame, from, to }: Correction,
  reach: number,
  kept: Iterable<number> = [],
): Track | null {
  /** How far it goes on one side: up to the next frame that was corrected. */
  const room = (way: 1 | -1) => {
    const pins = [...kept].map((k) => (k - frame) * way).filter((k) => k > 0 && k <= 10 * reach);
    return pins.length ? Math.min(...pins) : reach;
  };
  const at = indexAt(track, frame);
  const keyframes = [...track.keyframes];
  let moved = 0;
  for (const way of [-1, 1] as const) {
    const most = room(way);
    for (let i = at + way; keyframes[i] && !keyframes[i]!.hidden; i += way) {
      const share = 1 - Math.abs(keyframes[i]!.frame - frame) / most;
      if (share <= 0) break;
      keyframes[i] = { ...keyframes[i]!, shape: shifted(keyframes[i]!.shape, from, to, share) };
      moved += 1;
    }
  }
  return moved ? { ...track, keyframes } : null;
}

/** The largest distance between two shapes, in any of their numbers. */
function apart(a: TrackShape, b: TrackShape): number {
  if (!movesTo(a, b)) return Number.POSITIVE_INFINITY;
  let most = 0;
  const walk = (p: unknown, q: unknown): void => {
    if (typeof p === "number") most = Math.max(most, Math.abs(p - ((q as number) ?? 0)));
    else if (p && typeof p === "object")
      for (const [k, v] of Object.entries(p)) walk(v, (q as Record<string, unknown>)?.[k]);
  };
  walk(a, b);
  return most;
}

/**
 * Leaves out the keyframes that the others make up for: without them, nothing is further from
 * where it was than `off`. Null when all of them are needed.
 *
 * @param kept Frames that stay, because somebody corrected them.
 */
export function thinned(track: Track, off: number, kept: ReadonlySet<number>): Track | null {
  const { keyframes } = track;
  const stays = keyframes.map(({ frame, hidden = false, attributes = {}, shape }, i) => {
    const before = keyframes[i - 1];
    const after = keyframes[i + 1];
    return (
      !before ||
      !after ||
      kept.has(frame) ||
      hidden !== (before.hidden ?? false) ||
      hidden !== (after.hidden ?? false) ||
      JSON.stringify(attributes) !== JSON.stringify(before.attributes ?? {}) ||
      !movesTo(before.shape, shape) !== !movesTo(shape, after.shape)
    );
  });
  // Between two that stay, the one that is furthest off stays too, until none is too far off.
  const open: [number, number][] = [];
  let last = 0;
  stays.forEach((stay, i) => {
    if (!stay) return;
    if (i - last > 1) open.push([last, i]);
    last = i;
  });
  for (let pair = open.pop(); pair; pair = open.pop()) {
    const [from, to] = pair;
    if (keyframes[from]!.hidden) continue; // nobody sees where it is
    const line: Track = { keyframes: [keyframes[from]!, keyframes[to]!] };
    let worst = 0;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const { frame, shape } = keyframes[i]!;
      const distance = apart(shape, shapeAt(line, frame)!);
      if (distance > worst) [worst, at] = [distance, i];
    }
    if (worst <= off || at < 0) continue;
    stays[at] = true;
    if (at - from > 1) open.push([from, at]);
    if (to - at > 1) open.push([at, to]);
  }
  const left = keyframes.filter((_, i) => stays[i]);
  return left.length < keyframes.length ? { ...track, keyframes: left } : null;
}

// --- Frames and time -------------------------------------------------------------------------

export const msOf = (frame: number, fps: number): number => Math.round((frame * 1000) / fps);
/** The first frame of a moment. */
export const startFrame = (ms: number, fps: number): number => Math.round((ms * fps) / 1000);
/** The last frame of a moment, inclusive: it ends when the next frame begins. */
export const endFrame = (ms: number, fps: number): number =>
  Math.max(0, Math.round((ms * fps) / 1000) - 1);
