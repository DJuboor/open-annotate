import { expect, test } from "vitest";
import type { Header } from "./copy";
import { guessOf, inPatient, isAlong, leadOf, led } from "./lead";

/** Axial slices from the feet to the head, 1 mm pixels and 4 mm apart. */
const axial = {
  width: 200,
  height: 160,
  slices: 40,
  spacing: [1, 1, 4],
  matrix: [1, 0, 0, -100, 0, 1, 0, -80, 0, 0, 4, -80],
} as Header;
/** Sagittal slices of the same head: columns go back, rows go down, slices to the left. */
const sagittal = {
  width: 320,
  height: 320,
  slices: 180,
  spacing: [0.5, 0.5, 1],
  matrix: [0, 0, 1, -90, 0.5, 0, 0, -80, 0, -0.5, 0, 80],
} as Header;

test("a place leads to the same millimeters in a scan that was made in another direction", () => {
  const lead = leadOf(axial, sagittal, [0, 0, 0]);
  // The middle of the voxel (100, 80, 20) is at 0, 0, 0 in the patient.
  const there = led(lead, [100.5, 80.5, 20.5]);
  expect(there.map((n) => Math.round(n * 1000) / 1000)).toEqual([160.5, 160.5, 90.5]);
  expect(isAlong(lead, axial)).toBe(false);
  const back = led(leadOf(sagittal, axial, [0, 0, 0]), there);
  expect(back.map((n) => Math.round(n * 1000) / 1000)).toEqual([100.5, 80.5, 20.5]);
});

test("a scan leads to itself, and a shift is in millimeters of the patient", () => {
  expect(led(leadOf(axial, axial, [0, 0, 0]), [3, 5, 7.5])).toEqual([3, 5, 7.5]);
  expect(led(leadOf(axial, axial, [10, 0, 8]), [3, 5, 7.5])).toEqual([13, 5, 9.5]);
  expect(inPatient(axial, [0, 0, 1])).toEqual([0, 0, 4]);
  expect(isAlong(leadOf(axial, axial, [10, 0, 8]), axial)).toBe(true);
});

test("scans that do not agree begin with the middle of one on the middle of the other", () => {
  const near = { ...axial, matrix: axial.matrix!.map((n, i) => (i === 11 ? n + 20 : n)) };
  expect(guessOf(axial, near)).toEqual([0, 0, 0]);
  const far = { ...axial, matrix: axial.matrix!.map((n, i) => (i === 11 ? n + 400 : n)) };
  expect(guessOf(axial, far)).toEqual([0, 0, 400]);
  expect(led(leadOf(axial, far, [0, 0, 400]), [100, 80, 20])).toEqual([100, 80, 20]);
});
