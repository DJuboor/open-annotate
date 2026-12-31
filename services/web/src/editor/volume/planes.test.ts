import { expect, test } from "vitest";
import type { Header } from "./copy";
import { placeIn, planeOf, pointIn } from "./planes";

const ct = {
  width: 512,
  height: 400,
  slices: 100,
  spacing: [0.5, 0.5, 2.5],
  letters: { left: "R", right: "L", top: "A", bottom: "P", first: "I", last: "S" },
} as Header;

test("the other planes of a CT have the head up, and the right side or the front at the left", () => {
  const coronal = planeOf(ct, "rows");
  expect(coronal).toMatchObject({ title: "Coronal", width: 512, height: 100, tall: 5 });
  expect([coronal.across.letters, coronal.down.letters]).toEqual([
    ["R", "L"],
    ["S", "I"],
  ]);
  const sagittal = planeOf(ct, "columns");
  expect(sagittal).toMatchObject({ title: "Sagittal", width: 400, height: 100 });
  expect(sagittal.across.letters).toEqual(["A", "P"]);
  expect(planeOf(ct, "slices").title).toBe("Axial");
});

test("a scan whose slices go from side to side has its axial plane the usual way round", () => {
  const letters = { left: "A", right: "P", top: "S", bottom: "I", first: "R", last: "L" };
  const axial = planeOf({ ...ct, letters }, "columns");
  // Its rows and slices: from front to back, and from right to left.
  expect(planeOf({ ...ct, letters }, "rows").title).toBe("Axial");
  expect(planeOf({ ...ct, letters }, "rows").down.letters).toEqual(["A", "P"]);
  expect(planeOf({ ...ct, letters }, "rows").across.letters).toEqual(["R", "L"]);
  expect(axial.title).toBe("Coronal");
});

test("a point of a plane leads to its place in the scan and back", () => {
  for (const name of ["slices", "rows", "columns"] as const) {
    const plane = planeOf(ct, name);
    const place = placeIn(plane, [30, 20], [7, 8, 9]);
    expect(pointIn(plane, place)).toEqual([30, 20]);
  }
  expect(placeIn(planeOf(ct, "rows"), [30, 20], [7, 8, 9])).toEqual([30, 8, 80]);
});
