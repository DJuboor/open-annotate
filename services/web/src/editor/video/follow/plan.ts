/**
 * Which frames an object is followed in. What a person drew is never changed: an object is followed
 * from one of their keyframes to the next one, and what was followed before is made again when the
 * keyframe that it came from changes.
 */
import type { Keyframe, Track } from "../../types";
import { attributesAt, indexAt, isDrawn, isKeyframe, shapeAt, withKeyframe } from "../tracks";

export interface Plan {
  /** The frame in which it is known where the object is. */
  from: number;
  way: 1 | -1;
  /** The last frame to follow it in. */
  to: number;
  /** Right after that comes a keyframe that a person drew. */
  isBound: boolean;
  /** The end of the track when it was followed that far: what a person set, or none. */
  end: number | null;
}

/** It ends where it was seen last, and no person said that it does. */
const isOpen = ({ keyframes, end_frame: end }: Track): boolean => {
  const last = keyframes.at(-1)!;
  return end == null || (!isDrawn(last) && last.frame === end);
};

/**
 * From a frame on, or back from it, up to what a person drew. Null when there is nothing to do.
 *
 * @param isAsked Somebody wants it right here, so it also goes on from where they ended it.
 */
export function planFrom(
  track: Track,
  from: number,
  way: 1 | -1,
  count: number,
  isAsked = false,
): Plan | null {
  const drawn = track.keyframes.filter((k) => isDrawn(k) && (k.frame - from) * way > 0);
  const next = way > 0 ? drawn[0] : drawn.at(-1);
  const goesOn = isOpen(track) || (isAsked && track.end_frame! <= from);
  const end = way < 0 || goesOn ? null : track.end_frame!;
  const to = next ? next.frame - way : way > 0 ? (end ?? count - 1) : 0;
  return (to - from) * way > 0 ? { from, way, to, isBound: !!next, end } : null;
}

const isSame = (a: Keyframe, b: Keyframe): boolean =>
  a === b ||
  (!a.hidden === !b.hidden &&
    (a.shape === b.shape || JSON.stringify(a.shape) === JSON.stringify(b.shape)));

/** It says something else about the object from there on, such as an attribute, but not where it is. */
function isOnlyNoted(before: Track, keyframe: Keyframe): boolean {
  const shape = keyframe.hidden ? null : shapeAt(before, keyframe.frame);
  return !!shape && isSame({ ...keyframe, shape }, keyframe);
}

/**
 * The track of an object that is being followed, after a change. New keyframes that only note
 * something are not in the way, because nobody said that the object is there.
 */
export function withoutNotes(before: Track, after: Track): Track {
  const old = new Set(before.keyframes.map((k) => k.frame));
  const isNote = (k: Keyframe) => isDrawn(k) && !old.has(k.frame) && isOnlyNoted(before, k);
  if (!after.keyframes.some(isNote)) return after;
  const noted = (k: Keyframe): Keyframe => (isNote(k) ? { ...k, computed: "followed" } : k);
  return { ...after, keyframes: after.keyframes.map(noted) };
}

/**
 * The track after a correction, with the frame before it where it was. What was followed up to
 * there stays, and does not begin to move to where the object is now.
 */
export function pinnedBefore(before: Track, after: Track, frame: number): Track {
  const last = frame - 1;
  const at = indexAt(before, last);
  const shape = shapeAt(before, last);
  const isFollowed = before.keyframes.slice(at, at + 2).some((k) => !isDrawn(k));
  if (!shape || !isFollowed || isKeyframe(after, last)) return after;
  const attributes = { ...attributesAt(before, last) };
  return withKeyframe(after, last, { shape, hidden: false, attributes, computed: "followed" });
}

/** The keyframes that a change drew, moved, hid or showed, and those of a person that it took away. */
function changeIn(before: Track, after: Track) {
  const old = new Map(before.keyframes.filter(isDrawn).map((k) => [k.frame, k]));
  const now = new Map(after.keyframes.filter(isDrawn).map((k) => [k.frame, k]));
  const last = after.end_frame ?? Number.POSITIVE_INFINITY;
  return {
    drawn: [...now.values()].filter((k) => {
      const was = old.get(k.frame);
      if (was) return !isSame(was, k);
      return !isOnlyNoted(before, k) || !before.keyframes.every(isDrawn);
    }),
    gone: [...old.keys()].filter((frame) => !now.has(frame) && frame <= last),
  };
}

/**
 * From which frames an object is followed again after a person changed its track.
 *
 * @param before The track as it was, or nothing when it was just drawn.
 */
export function toFollowAgain(before: Track | undefined, after: Track): number[] {
  const { keyframes } = after;
  if (!before) return keyframes.length === 1 && isDrawn(keyframes[0]!) ? [keyframes[0]!.frame] : [];
  const { drawn, gone } = changeIn(before, after);
  const seen = drawn.filter((k) => !k.hidden);
  const [only, more] = seen.length ? seen : drawn;
  const frames: number[] = [];
  const wasFollowed = (from: number) => {
    const next = keyframes.find((k) => isDrawn(k) && k.frame > from)?.frame ?? Infinity;
    return before.keyframes.some((k) => !isDrawn(k) && k.frame > from && k.frame < next);
  };
  if (only && !more) {
    const isLast = !keyframes.some((k) => k.frame > only.frame);
    if (isLast || wasFollowed(only.frame)) frames.push(only.frame);
  }
  // Without a keyframe, what was followed from it comes from the one before.
  const origin =
    gone.length === 1 && keyframes.findLast((k) => isDrawn(k) && k !== only && k.frame < gone[0]!);
  if (origin && wasFollowed(origin.frame)) frames.unshift(origin.frame);
  return frames;
}
