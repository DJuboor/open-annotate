import { describe, expect, it } from "vitest";
import type { Schemas } from "@/api/client";
import type { Label, LabelSchema, Labels } from "../types";
import { atFrame } from "../video/projection";
import { trackFrom } from "../video/tracks";
import { isKnown, madeIn, newAmong, offersFor, seenIn } from "./suggest";

const box = (x: number, class_id = "car", page?: number) =>
  ({ class_id, kind: "bbox", data: { x, y: 0, w: 100, h: 100, ...(page && { page }) } }) as const;
const labels = (...all: object[]): Labels =>
  new Map(all.map((l, i) => [String(i), { id: String(i), ...l } as Label]));

describe("what a model says", () => {
  it("counts once when somebody labeled it already", () => {
    expect(isKnown(box(5), labels(box(0)))).toBe(true);
    expect(isKnown(box(50), labels(box(0)))).toBe(false);
    expect(isKnown(box(5), labels(box(0, "bus")))).toBe(false);
    expect(isKnown(box(5, "car", 2), labels(box(0, "car", 1)))).toBe(false);
    const segment = (start_ms: number, end_ms: number) =>
      ({ class_id: "voice", kind: "segment", data: { start_ms, end_ms } }) as const;
    expect(isKnown(segment(0, 950), labels(segment(0, 1000)))).toBe(true);
    expect(isKnown(segment(900, 2000), labels(segment(0, 1000)))).toBe(false);
  });

  it("is no second heartbeat where somebody marked one, whatever kind they said it is", () => {
    const beat = (ms: number, class_id = "normal") =>
      ({ class_id, kind: "segment", data: { start_ms: ms, end_ms: ms } }) as const;
    expect(isKnown(beat(1000), labels(beat(1020, "premature")))).toBe(true);
    expect(isKnown(beat(1000), labels(beat(1300, "premature")))).toBe(false);
    const noise = { ...beat(0, "noise"), data: { start_ms: 0, end_ms: 9000 } };
    expect(isKnown(beat(1000), labels(noise))).toBe(false);
    const there = labels(beat(3000), noise, beat(1020, "premature"), beat(2000));
    const found = [beat(900), beat(1061), beat(2060), beat(2500), beat(9000)];
    expect(newAmong(found, there).map((l) => l.data.start_ms)).toEqual([900, 2500, 9000]);
  });

  it("becomes a track from the frame of a video in which it was found", () => {
    const shape = { x: 0, y: 0, w: 100, h: 100 };
    const there = atFrame(800, new Map());
    const known = labels({ ...box(0), data: trackFrom(700, shape) });
    expect(isKnown(box(5), seenIn(there, known))).toBe(true);
    expect(isKnown(box(5), seenIn(atFrame(600, new Map()), known))).toBe(false);
    expect(madeIn(there, { ...box(0), attributes: {} } as Label).data).toEqual(
      trackFrom(800, shape),
    );
  });

  it("counts a track once when it goes with one of a person in most frames that both have", () => {
    const moving = (from: number, x: number, class_id = "car") => ({
      ...box(0, class_id),
      data: {
        keyframes: [
          { frame: from, shape: { x, y: 0, w: 100, h: 100 } },
          { frame: from + 100, shape: { x: x + 500, y: 0, w: 100, h: 100 } },
        ],
        end_frame: from + 120,
      },
    });
    expect(isKnown(moving(0, 10), labels(moving(0, 0)))).toBe(true);
    expect(isKnown(moving(50, 260), labels(moving(0, 0)))).toBe(true);
    expect(isKnown(moving(0, 90), labels(moving(0, 0)))).toBe(false);
    expect(isKnown(moving(0, 10), labels(moving(0, 0, "bus")))).toBe(false);
    expect(isKnown(moving(200, 0), labels(moving(0, 0)))).toBe(false);
    // One that a person drew once stays there to the end of the video.
    const still = { ...box(0), data: trackFrom(0, { x: 0, y: 0, w: 100, h: 100 }) };
    expect(isKnown(moving(0, 0), labels(still))).toBe(false);
    expect(isKnown({ ...still, class_id: "car" }, labels(still))).toBe(true);
  });

  it("never replaces an answer somebody gave", () => {
    const answer = (value: string, target?: string) =>
      ({ class_id: "weather", kind: "answer", data: { value, target } }) as const;
    expect(isKnown(answer("rain"), labels(answer("sun")))).toBe(true);
    expect(isKnown(answer("rain", "messages/1"), labels(answer("sun")))).toBe(false);
  });
});

it("offers what fits the item and the label schema", () => {
  const can = (task: string, modality = "image", interactive = false) =>
    ({ task, modalities: [modality], interactive }) as Schemas["Capability"];
  const model = {
    id: "m",
    name: "Model",
    kind: "http",
    capabilities: [
      can("detect"),
      can("segment", "image", true),
      can("classify"),
      can("transcribe", "audio"),
      can("embed"),
    ],
  } as Schemas["ModelOut"];
  const schema = { classes: [{ id: "car", name: "Car", kinds: ["bbox"] }] } as LabelSchema;
  const offered = (modality: string) =>
    offersFor([model], modality, schema).map((o) => [o.task, !!o.words]);
  expect(offered("image")).toEqual([["detect", false]]);
  expect(offered("audio")).toEqual([["transcribe", true]]);
  // The stages of sleep are marked like speech, and nobody speaks in them.
  const stages = { ...model, capabilities: [can("transcribe", "series")] };
  expect(offersFor([stages], "series", schema)[0]?.does).toBe("Finds things and marks them");
});

/** Given a model that only finds boxes, or knows a few classes, it is offered for those it can do. */
it("offers a model only for the classes that it can label", () => {
  const schema = {
    classes: [
      { id: "1", name: "Road", kinds: ["polygon"] },
      { id: "2", name: "Car", kinds: ["polygon", "bbox"] },
    ],
  } as LabelSchema;
  const offered = (able: Partial<Schemas["Capability"]>, wanted = schema) =>
    offersFor(
      [
        {
          capabilities: [{ task: "detect", modalities: ["image"], ...able }],
        } as Schemas["ModelOut"],
      ],
      "image",
      wanted,
    ).map((o) => o.classIds);
  expect(offered({ kinds: ["bbox"] })).toEqual([["2"]]);
  expect(offered({ kinds: ["bbox"] }, { ...schema, classes: [schema.classes![0]!] })).toEqual([]);
  expect(offered({ kinds: ["mask"] })).toEqual([["1", "2"]]);
  expect(offered({ kinds: [], classes: [{ id: "x", name: "road" }] })).toEqual([["1"]]);
});
