import { describe, expect, it } from "vitest";
import { leftAt } from "../required";
import type { Attribute, Label, Payloads, Track } from "../types";
import * as t from "./tracks";
// Made with shape_at of the server (geometry.py), so both must agree to the last digit.
import fixture from "./tracks.fixture.json";

const box = (x: number) => ({ x, y: 0, w: 10, h: 10 });
const track = (frames: Record<number, number | "hidden">, end: number | null = null): Track => ({
  keyframes: Object.entries(frames).map(([frame, x]) => ({
    frame: Number(frame),
    shape: box(x === "hidden" ? 0 : x),
    hidden: x === "hidden",
    attributes: {},
  })),
  end_frame: end,
});
/** Where the box is at each frame, "-" while it is out of view. */
const seen = (value: Track | null, last = 12) =>
  Array.from({ length: last + 1 }, (_, f) => {
    const shape = value && (t.shapeAt(value, f) as Payloads["bbox"] | null);
    return shape ? shape.x : "-";
  }).join(" ");

const MOVING = track({ 0: 0, 10: 100 });

describe("positions", () => {
  it.each(fixture)("are the same as on the server: $name", ({ track, at }) => {
    for (const [frame, shape] of at) {
      expect(t.shapeAt(track as unknown as Track, frame as number)).toStrictEqual(shape);
    }
  });
});

describe("a track with a keyframe in every frame", () => {
  const DENSE = track(Object.fromEntries(Array.from({ length: 13 }, (_, f) => [f, f * 10])));
  const moved = (data: Track, frame: number, x: number) =>
    t.withKeyframe(data, frame, { shape: box(x), hidden: false });

  it("moves the frames around a correction, less the further away", () => {
    const after = moved(DENSE, 6, 100);
    const found = t.correctionIn(DENSE, after)!;
    expect(found).toEqual({ frame: 6, from: box(60), to: box(100) });
    expect(seen(t.movedAround(after, found, 4))).toBe(
      "0 10 20 40 60 80 100 100 100 100 100 110 120",
    );
    expect(after.keyframes[2]).toBe(t.movedAround(after, found, 4)!.keyframes[2]);
  });

  it("goes as far as the next frame that was corrected, and leaves that alone", () => {
    const first = moved(DENSE, 2, 60);
    const second = moved(first, 10, 140);
    const found = t.correctionIn(first, second)!;
    expect(seen(t.movedAround(second, found, 4, [2, 10]))).toBe(
      "0 10 60 35 50 65 80 95 110 125 140 140 140",
    );
  });

  it("stops where the object is out of view, and says nothing about other changes", () => {
    const hidden = t.withKeyframe(DENSE, 4, { hidden: true });
    expect(t.correctionIn(DENSE, hidden)).toBeNull();
    expect(t.correctionIn(DENSE, t.withoutKeyframe(DENSE, 4)!)).toBeNull();
    const after = moved(hidden, 6, 100);
    const around = t.movedAround(after, t.correctionIn(hidden, after)!, 6)!;
    expect(around.keyframes[3]).toBe(after.keyframes[3]);
  });

  it("needs only the keyframes where the way changes", () => {
    expect(t.thinned(DENSE, 1, new Set())!.keyframes.map((k) => k.frame)).toEqual([0, 12]);
    expect(t.thinned(DENSE, 1, new Set([5]))!.keyframes.map((k) => k.frame)).toEqual([0, 5, 12]);
    const bent = track({ 0: 0, 1: 10, 2: 20, 3: 30, 4: 30.5, 5: 30, 6: 30 });
    const left = t.thinned(bent, 1, new Set())!;
    expect(left.keyframes.map((k) => k.frame)).toEqual([0, 3, 6]);
    const gone = track({ 0: 0, 1: 10, 2: 20, 3: "hidden", 4: "hidden", 5: 40, 6: 50 });
    expect(seen(t.thinned(gone, 1, new Set()) ?? gone, 6)).toBe(seen(gone, 6));
    expect(t.thinned(track({ 0: 0, 5: 10, 9: 0 }), 1, new Set())).toBeNull();
  });
});

describe("changing a track", () => {
  it("keeps the way up to where the object goes out of view, and back on the way to the next place", () => {
    const hidden = t.hideFrom(MOVING, 4);
    expect(seen(hidden)).toBe("0 10 20 30 - - - - - - 100 100 100");
    expect(seen(t.showFrom(hidden!, 9))).toBe("0 10 20 30 - - - - - 90 100 100 100");
    expect(t.partsOf(hidden!, 12)).toEqual([
      { from: 0, to: 3, hidden: false },
      { from: 4, to: 9, hidden: true },
      { from: 10, to: 12, hidden: false },
    ]);
    expect(t.hideFrom(MOVING, 0)).toBeNull();
  });

  it("ends, goes on, and comes back later", () => {
    const ended = t.endAt(MOVING, 4)!;
    expect(seen(ended)).toBe("0 10 20 30 40 - - - - - - - -");
    expect(ended.keyframes).toHaveLength(2);
    expect(seen(t.toTheEnd(ended))).toBe("0 10 20 30 40 40 40 40 40 40 40 40 40");
    expect(seen(t.showFrom(ended, 8))).toBe("0 10 20 30 40 - - - 40 40 40 40 40");
    expect(seen(t.endAt(t.hideFrom(MOVING, 4)!, 6))).toBe("0 10 20 30 - - - - - - - - -");
  });

  it("splits without moving anything, and joins again", () => {
    const [a, b] = t.splitAt(MOVING, 4)!;
    expect(seen(a)).toBe("0 10 20 30 - - - - - - - - -");
    expect(seen(b)).toBe("- - - - 40 50 60 70 80 90 100 100 100");
    expect(seen(t.joined(b, a))).toBe(seen(MOVING));
    expect(t.splitAt(MOVING, 0)).toBeNull();
    expect(t.splitAt(ended(4), 5)).toBeNull();
  });
  const ended = (frame: number) => t.endAt(MOVING, frame)!;

  it("joins tracks with a gap, that touch, and that overlap", () => {
    const later = track({ 8: 80, 10: 100 }, 11);
    expect(seen(t.joined(track({ 0: 0 }, 5), later))).toBe("0 0 0 0 0 0 - - 80 90 100 100 -");
    expect(seen(t.joined(track({ 0: 0 }, 7), later))).toBe("0 0 0 0 0 0 0 0 80 90 100 100 -");
    expect(seen(t.joined(track({ 0: 0 }), later))).toBe("0 10 20 30 40 50 60 70 80 90 100 100 -");
    expect(seen(t.joined(MOVING, later))).toBe("0 10 20 30 40 50 60 70 80 90 100 100 -");
  });

  it("deletes keyframes, but never the last one", () => {
    expect(seen(t.withoutKeyframe(track({ 0: 0, 2: 5, 4: 40 }), 2))).toBe(
      seen(track({ 0: 0, 4: 40 })),
    );
    expect(t.withoutKeyframe(track({ 3: 1 }), 3)).toBeNull();
    expect(t.withoutKeyframe(MOVING, 3)).toBeNull();
  });

  it("changes an attribute up to its next change, without moving anything", () => {
    let value = t.withAttribute(track({ 0: 0, 4: 40, 8: 80, 10: 100 }), 8, "seen", "partly");
    value = t.withAttribute(value, 2, "seen", "fully");
    expect(seen(value)).toBe(seen(MOVING));
    expect([1, 2, 5, 8, 12].map((f) => t.attributesAt(value, f).seen)).toEqual([
      undefined,
      "fully",
      "fully",
      "partly",
      "partly",
    ]);
  });

  it("extends a track that ended when it gets a keyframe after its end", () => {
    expect(t.withKeyframe(track({ 0: 0 }, 5), 9, { shape: box(90) }).end_frame).toBe(9);
  });
});

describe("a track that was followed", () => {
  const followed = (...frames: number[]): Track => {
    const { keyframes, end_frame } = track(Object.fromEntries(frames.map((f) => [f, f * 10])));
    const isDrawn = (frame: number) => frame === 0 || frame === 8;
    return {
      keyframes: keyframes.map((k) => (isDrawn(k.frame) ? k : { ...k, computed: "followed" })),
      end_frame,
    };
  };
  const TRACK = followed(0, 2, 5, 8, 10, 12);
  const drawn = (value: Track | null) =>
    value!.keyframes.filter(t.isDrawn).map(({ frame }) => frame);

  it("says what nobody drew, and where people want to look", () => {
    expect(t.followedIn(TRACK, 20)).toEqual([[0, 20]]);
    expect(t.followedIn(followed(0, 2, 8), 20)).toEqual([[0, 7]]);
    expect(t.stopsIn(t.withAttribute(TRACK, 3, "seen", "partly"))).toEqual([0, 3, 8]);
  });

  it("has a keyframe of a person wherever they place, hide or end it, and nowhere else", () => {
    expect(drawn(t.withKeyframe(TRACK, 5, { shape: box(1) }))).toEqual([0, 5, 8]);
    expect(drawn(t.hideFrom(TRACK, 3))).toEqual([0, 3, 8]);
    expect(drawn(t.endAt(TRACK, 11))).toEqual([0, 8, 11]);
    expect(drawn(t.withAttribute(TRACK, 3, "seen", "partly"))).toEqual([0, 8]);
  });

  it("lets keyframes move over what was followed, up to the next one that is drawn", () => {
    expect(t.roomOf(TRACK, 3, 20)).toEqual([1, 20]);
    const moved = t.moveKeyframe(TRACK, 3, 4);
    expect(moved.keyframes.map((k) => k.frame)).toEqual([0, 2, 4, 10, 12]);
    expect(drawn(moved)).toEqual([0, 4]);
  });
});

it("turns moments into frames and back at any frame rate", () => {
  for (const fps of [5, 23.976, 25, 29.97, 50, 59.94, 120, 240]) {
    for (const frame of [0, 1, 2, 7, 1001, 215_783]) {
      expect(t.startFrame(t.msOf(frame, fps), fps)).toBe(frame);
      expect(t.endFrame(t.msOf(frame + 1, fps), fps)).toBe(frame);
    }
  }
});

it("finds the first visible keyframe in which a required value is missing", () => {
  const attribute = { id: "seen", required: true, per_frame: true } as Attribute;
  const label = (data: Track) => ({ kind: "bbox", data, attributes: {} }) as unknown as Label;
  const some = t.withAttribute(track({ 0: 0, 4: "hidden", 8: 80 }), 8, "seen", "fully");
  expect(leftAt(attribute, label(some))).toBe(0);
  expect(leftAt(attribute, label(t.withAttribute(some, 0, "seen", "fully")))).toBeUndefined();
});
