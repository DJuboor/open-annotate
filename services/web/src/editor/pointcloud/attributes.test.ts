import { expect, it } from "vitest";
import type { Attribute, Label } from "../types";
import { attributesAt } from "../video/tracks";
import { attributesOfDrive } from "./attributes";
import type { Viewer } from "./viewer";

const activity = { id: "activity", per_frame: true } as Attribute;
const shape = { center: [1, 2, 3], size: [4, 2, 1], rotation: [0, 0, 0] };

/** An object with keyframes at the scans 0, 4 and 8. */
const fresh = { attributes: {}, data: { keyframes: [0, 4, 8].map((frame) => ({ frame, shape })) } };

function storeAt(frame: number, whole = false) {
  const viewer = { state: { whole }, isStill: () => true } as unknown as Viewer;
  return attributesOfDrive(viewer, { at: frame, open: (t) => t, close: (t) => t });
}
const along = ({ data }: Label, ...frames: number[]) =>
  frames.map((f) => attributesAt(data as never, f).activity);

it("takes the first value for every scan, and later ones from their scan on", () => {
  const label = storeAt(4).write(fresh as never, activity, "parked");
  expect(along(label, 0, 4, 8)).toEqual(["parked", "parked", "parked"]);
  const changed = storeAt(6).write(label, activity, "moving");
  expect(along(changed, 0, 5, 6, 8)).toEqual(["parked", "parked", "moving", "moving"]);
  expect(storeAt(6).note!(activity, label)).toBe("from this scan on");
});

it("changes what stands still in every scan, where the whole drive is shown", () => {
  const label = storeAt(4).write(fresh as never, activity, "parked");
  const changed = storeAt(6, true).write(label, activity, "stopped");
  expect(along(changed, 0, 4, 8)).toEqual(["stopped", "stopped", "stopped"]);
});
