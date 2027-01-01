import { describe, expect, it } from "vitest";
import { maskOf } from "../../canvas/mask";
import type { Payloads, Track } from "../../types";
import { shapeAt, trackFrom, withAttribute, withKeyframe } from "../tracks";
import { planFrom } from "./plan";
import type { Row } from "./run";
import { Stretch } from "./stretch";

const box = (x: number) => ({ x, y: 0, w: 20, h: 20 });
const rows = (from: number, to: number, x: (frame: number) => number | null): Row[] => {
  const way = to < from ? -1 : 1;
  return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => {
    const frame = from + i * way;
    const at = x(frame);
    return { frame, box: at === null ? null : [at, 0, 20, 20] };
  });
};
/** The keyframes: those that a person drew with a star, and a line where it is hidden. */
const written = ({ keyframes, end_frame }: Track) =>
  `${keyframes.map((k) => `${k.frame}${k.computed ? "" : "*"}${k.hidden ? "-" : ""}`).join(" ")} until ${end_frame ?? "the end"}`;
const from = (track: Track, frame: number, way: 1 | -1 = 1) =>
  new Stretch(planFrom(track, frame, way, 100, true)!, track, "bbox");

const DRAWN = trackFrom(10, box(0));

describe("an outline that is made again in every frame", () => {
  const ring = (x: number, w = 20) =>
    ({
      rings: [
        [
          [x, 0],
          [x + w, 0],
          [x + w, 20],
        ],
      ],
    }) as never;
  const area = maskOf([[2, 2, 10]], 40, 30)!;
  const outlined = (kind: "polygon" | "mask", way: 1 | -1 = 1) => {
    const track = {
      ...trackFrom(50, kind === "mask" ? area : ring(0)),
      end_frame: way < 0 ? 70 : null,
    };
    const stretch = new Stretch(planFrom(track, 50, way, 60)!, track, kind);
    stretch.remakes(true);
    return { track, stretch };
  };

  it("moves with the box until then, and is done after the last box", () => {
    const { track, stretch } = outlined("polygon");
    stretch.add(
      rows(51, 59, (f) => f - 50),
      59,
      "end",
    );
    const moved = stretch.into(track);
    expect([written(moved), stretch.isOver]).toEqual(["50* 59 until 59", false]);
    for (let next = stretch.nextBox(); next; next = stretch.nextBox())
      stretch.addOutline(ring(next.box[0], next.frame));
    const made = stretch.into(moved);
    expect([written(made), stretch.isOver]).toEqual([
      "50* 51 52 53 54 55 56 57 58 59 until the end",
      true,
    ]);
    expect(shapeAt(made, 55)).toEqual(ring(5, 55));
  });

  it("is hidden while the object is, in both directions", () => {
    for (const [way, last, expected] of [
      [1, 55, "50* 51 52- 54 55 until 55"],
      [-1, 45, "45 46 47- 49 50* until 70"],
    ] as const) {
      const { track, stretch } = outlined("polygon", way);
      const seen = (f: number) => ([50 + 2 * way, 50 + 3 * way].includes(f) ? null : 0);
      stretch.add(rows(50 + way, last, seen), last, "gone");
      while (stretch.nextBox()) stretch.addOutline(ring(0));
      expect(written(stretch.into(track))).toBe(expected);
    }
  });

  it("grows only as far as it was made again when it is a brushed area", () => {
    const { track, stretch } = outlined("mask");
    stretch.add(
      rows(51, 59, () => 0),
      59,
      "end",
    );
    expect(stretch.into(track)).toBe(track);
    stretch.addOutline(area);
    expect(written(stretch.into(track))).toBe("50* 51 until 51");
  });
});

describe("what was followed", () => {
  it("becomes few keyframes, and the track grows with them", () => {
    const stretch = from(DRAWN, 10);
    // It stands still up to frame 50, and then goes by 5 pixels in each frame.
    const where = (frame: number) => Math.max(0, frame - 50) * 5;
    stretch.add(rows(11, 60, where), 60, null);
    const half = stretch.into(DRAWN);
    expect(half.end_frame).toBe(60);
    stretch.add(rows(61, 99, where), 99, "end");
    const whole = stretch.into(half);
    expect(whole.end_frame).toBeNull();
    expect(whole.keyframes.length).toBeLessThan(6);
    for (const frame of [30, 50, 75, 99])
      expect(
        Math.abs((shapeAt(whole, frame) as Payloads["bbox"]).x - where(frame)),
      ).toBeLessThanOrEqual(1);
    expect(whole.keyframes[0]).toBe(DRAWN.keyframes[0]);
  });

  it("is hidden while it is gone, and ends where it was seen last when it stays away", () => {
    const stretch = from(DRAWN, 10);
    stretch.add(
      rows(11, 99, (f) => (f < 30 || (f > 40 && f < 60) ? 0 : null)),
      99,
      "end",
    );
    expect(written(stretch.into(DRAWN))).toBe("10* 29 30- 41 59 until 59");
  });

  it("stays away up to where a person drew it again, and changes nothing after that", () => {
    const track = withKeyframe(DRAWN, 50, { shape: box(90), hidden: false });
    const stretch = from(track, 10);
    stretch.add(
      rows(11, 20, () => 0),
      20,
      "gone",
    );
    expect(written(stretch.into(track))).toBe("10* 20 21- 50* until the end");
  });

  it("goes back to where it came into view, and keeps what comes after", () => {
    const track = { ...trackFrom(50, box(0)), end_frame: 70 };
    const stretch = from(track, 50, -1);
    stretch.add(
      rows(49, 10, (f) => (f > 40 || (f < 35 && f > 20) ? 0 : null)),
      10,
      "gone",
    );
    expect(written(stretch.into(track))).toBe("21 34 35- 41 50* until 70");
  });

  it("leaves what a person drew as it is when nothing is found", () => {
    const stretch = from(DRAWN, 10);
    stretch.add(
      rows(11, 41, () => null),
      41,
      "gone",
    );
    expect(stretch.into(DRAWN)).toEqual(DRAWN);
  });

  it("keeps attributes, and where they change", () => {
    const followed = from(DRAWN, 10);
    followed.add(
      rows(11, 99, () => 0),
      99,
      "end",
    );
    const noted = withAttribute(followed.into(DRAWN), 60, "seen", "partly");
    const again = from(noted, 10);
    again.add(
      rows(11, 99, () => 5),
      99,
      "end",
    );
    const { keyframes } = again.into(noted);
    expect(keyframes.find((k) => k.frame === 60)).toMatchObject({
      attributes: { seen: "partly" },
      computed: "followed",
    });
    expect(keyframes.at(-1)!.attributes).toEqual({ seen: "partly" });
  });

  it("moves and grows every kind of shape with the box around it", () => {
    const outline = { rings: [[[0, 0], [20, 0], [20, 20]]] } as Payloads["polygon"]; // biome-ignore format: points
    const track = trackFrom(0, outline);
    const stretch = new Stretch(planFrom(track, 0, 1, 100)!, track, "polygon");
    stretch.add([{ frame: 1, box: [10, 10, 40, 20] }], 1, null);
    expect(stretch.into(track).keyframes[1]!.shape).toEqual({
      rings: [[[10, 10], [50, 10], [50, 30]]], // biome-ignore format: points
    });
  });
});

it("goes on from where it was when it starts a second time", () => {
  const stretch = from(DRAWN, 10);
  expect(stretch.order(1)).toMatchObject({ job: 1, from: { frame: 10, isHidden: false }, to: 99 });
  stretch.add(
    rows(11, 40, (f) => (f < 30 ? 0 : null)),
    40,
    null,
  );
  stretch.into(DRAWN);
  expect(stretch.order(2)).toMatchObject({ drawn: { frame: 10 }, from: { frame: 29 } });
});
