import { describe, expect, it } from "vitest";
import type { Keyframe, Track } from "../../types";
import * as t from "../tracks";
import { planFrom, toFollowAgain, withoutNotes } from "./plan";

const box = (x: number) => ({ x, y: 0, w: 10, h: 10 });
/** "0* 10 30-": drawn in frame 0, followed in 10, and hidden from 30 on. */
const track = (keyframes: string, end: number | null = null): Track => ({
  keyframes: keyframes.split(" ").map((text): Keyframe => {
    const frame = Number.parseInt(text, 10);
    const key = { frame, shape: box(frame), hidden: text.includes("-"), attributes: {} };
    return text.includes("*") ? key : { ...key, computed: "followed" };
  }),
  end_frame: end,
});
const drag = (value: Track, frame: number) =>
  t.withKeyframe(value, frame, { shape: box(500), hidden: false });

const FOLLOWED = track("0* 10 20 30 40* 50 60", 60);

describe("what is followed again", () => {
  const again = (change: Track | null, before = FOLLOWED) => toFollowAgain(before, change!);

  it("is a shape that was just drawn, and no track that was pasted", () => {
    expect(toFollowAgain(undefined, track("5*"))).toEqual([5]);
    expect(toFollowAgain(undefined, FOLLOWED)).toEqual([]);
  });

  it("starts from what somebody moved, hid, showed or copied", () => {
    expect(again(drag(FOLLOWED, 15))).toEqual([15]);
    expect(again(drag(FOLLOWED, 0))).toEqual([0]);
    expect(again(t.hideFrom(FOLLOWED, 50))).toEqual([50]);
    expect(again(t.showFrom(track("0* 10 20-", 60), 30), track("0* 10 20-", 60))).toEqual([30]);
  });

  it("starts from the keyframe before one that was deleted, and from both ends of one that moved", () => {
    expect(again(t.withoutKeyframe(FOLLOWED, 40))).toEqual([0]);
    expect(again(t.moveKeyframe(FOLLOWED, 4, 25))).toEqual([0, 25]);
  });

  it("is nothing where no model followed anything, and the next keyframe is there", () => {
    const drawn = track("0* 40* 80*");
    expect(again(drag(drawn, 20), drawn)).toEqual([]);
    expect(again(drag(drawn, 90), drawn)).toEqual([90]);
  });

  it("is nothing after another attribute, a split or the end, because nobody moved anything", () => {
    expect(again(t.withAttribute(FOLLOWED, 15, "seen", "partly"))).toEqual([]);
    for (const ended of [t.splitAt(FOLLOWED, 25)![0], t.endAt(FOLLOWED, 55)!])
      expect(again(ended).flatMap((from) => planFrom(ended, from, 1, 100) ?? [])).toEqual([]);
  });
});

describe("how far it is followed", () => {
  it("goes up to the next keyframe that a person drew, and never over it", () => {
    expect(planFrom(FOLLOWED, 15, 1, 100)).toMatchObject({ to: 39, isBound: true });
    expect(planFrom(FOLLOWED, 15, -1, 100)).toMatchObject({ to: 1, isBound: true });
    expect(planFrom(track("0* 1*"), 0, 1, 100)).toBeNull();
  });

  it("goes to the end of the video, unless a person ended the track", () => {
    expect(planFrom(FOLLOWED, 40, 1, 100)).toMatchObject({ to: 99, end: null });
    const ended = t.endAt(FOLLOWED, 55)!;
    expect(planFrom(ended, 40, 1, 100)).toMatchObject({ to: 54 });
    expect(planFrom(track("0*", 30), 0, 1, 100)).toMatchObject({ to: 30, end: 30 });
    expect(planFrom(track("0*", 30), 30, 1, 100)).toBeNull();
    expect(planFrom(track("0*", 30), 30, 1, 100, true)).toMatchObject({ to: 99, end: null });
  });
});

it("does not take an attribute for a place while an object is followed", () => {
  const before = track("0* 10 20", 20);
  const noted = withoutNotes(
    before,
    t.withKeyframe(before, 20, { attributes: { seen: "partly" } }),
  );
  expect(noted.keyframes.map((k) => k.computed)).toEqual([undefined, "followed", "followed"]);
  const moved = drag(before, 20);
  expect(withoutNotes(before, moved)).toBe(moved);
});
