import { describe, expect, it } from "vitest";
import { countInside, parseCloud, pointUnder } from "./cloud";
import { type Box, cornersOf, entry, fromData, placeIn, pointOf, pulled, toData } from "./cuboid";
import { facing, fitObject, groundNear, refit } from "./fit";
import { car, file, scene } from "./testing";

const close = (a: readonly number[], b: readonly number[], by: number) => {
  for (const [i, v] of a.entries()) expect(Math.abs(v - b[i]!)).toBeLessThan(by);
};

describe("boxes", () => {
  it("keeps coordinates of the original file", () => {
    const data = { center: [500_010.1234, 20, 3], size: [4, 2, 1], rotation: [0, 0, 190] };
    const box = fromData(data as never, [500_000, 0, 0]);
    expect(box.center[0]).toBeCloseTo(10.1234);
    expect(toData(box, [500_000, 0, 0])).toEqual({
      center: [500_010.123, 20, 3],
      size: [4, 2, 1],
      rotation: [0, 0, -170],
    });
  });

  it("turns x toward y, and starts corners at the front left", () => {
    const box: Box = { center: [1, 2, 0], size: [4, 2, 1], rotation: [0, 0, 90] };
    close(pointOf(box, [2, 0, 0]), [1, 4, 0], 1e-9);
    close(cornersOf(box)[0]!, [0, 4, -0.5], 1e-9);
    const tilted: Box = { center: [1, 2, 3], size: [4, 2, 1], rotation: [10, 20, 30] };
    close(placeIn(tilted, pointOf(tilted, [0.3, -0.2, 0.1])), [0.3, -0.2, 0.1], 1e-9);
    // Rz(30) Ry(20) Rx(10) applied to x, y and z, as the server describes it
    close(pointOf({ ...tilted, center: [0, 0, 0] }, [1, 0, 0]), [0.8138, 0.4698, -0.342], 1e-3);
    close(pointOf({ ...tilted, center: [0, 0, 0] }, [0, 1, 0]), [-0.441, 0.8826, 0.1632], 1e-3);
  });

  it("leaves the other side where it is when one is pulled", () => {
    const box: Box = { center: [0, 0, 0], size: [4, 2, 1], rotation: [0, 0, 90] };
    const longer = pulled(box, [1, 0, 0], [1, 5, 5]);
    expect(longer.size).toEqual([5, 2, 1]);
    close(pointOf(longer, [-2.5, 0, 0]), pointOf(box, [-2, 0, 0]), 1e-9);
  });

  it("finds where a ray enters", () => {
    const box: Box = { center: [10, 0, 0], size: [4, 2, 1], rotation: [0, 0, 90] };
    expect(entry(box, [0, 0, 0], [1, 0, 0])).toBeCloseTo(9);
    expect(entry(box, [0, 3, 0], [1, 0, 0])).toBeNull();
  });
});

describe("fitting", () => {
  it("counts points and finds the slope of the ground", () => {
    const cloud = parseCloud(file(scene(car(12, 5, 0))));
    const ground = groundNear(cloud, 12, 5);
    expect(ground(12, 5)).toBeCloseTo(0.24, 1);
    expect(ground(17, 5) - ground(12, 5)).toBeCloseTo(0.1, 1);
    const all = { center: [0, 0, 0], size: [200, 200, 200], rotation: [0, 0, 0] } as Box;
    expect(countInside(cloud, all)).toBe(cloud.count);
  });

  it.each([
    [12, 5, 0],
    [12, -5, 33],
    [-9, 4, -62],
  ])("finds a car at %d, %d turned by %d° from the two sides that are seen", (x, y, yaw) => {
    const truth = car(x, y, yaw);
    const cloud = parseCloud(file(scene(truth)));
    const seed = scene(truth).at(-1) as [number, number, number];
    const fit = fitObject(cloud, seed, { sensor: [0, 0, 0] });
    if (typeof fit === "string") throw new Error(fit);
    close(fit.box.center, truth.center, 0.12);
    close(fit.box.size, truth.size, 0.15);
    expect(Math.abs(fit.box.rotation[2] - yaw)).toBeLessThan(1.5);
  });

  it("does not hand the wrong width of one box on to the next", () => {
    const cloud = parseCloud(file(scene(car(12, 5, 33))));
    const seed = scene(car(12, 5, 33)).at(-1) as [number, number, number];
    const widthWith = (isSure: boolean) => {
      const fit = fitObject(cloud, seed, { sensor: [0, 0, 0], typical: [4.5, 3.4, 1.5], isSure });
      return typeof fit === "string" ? 0 : fit.box.size[1];
    };
    expect(widthWith(false)).toBeCloseTo(1.8, 0);
    expect(widthWith(true)).toBeCloseTo(3.4, 0); // several say so, and this one is half hidden
  });

  it("fills in the length of a car seen from behind with the usual one", () => {
    const truth = car(15, 0.3, 2);
    const cloud = parseCloud(file(scene(truth)));
    const seed = [12.75, 0.3, 1] as const;
    const fit = fitObject(cloud, seed, { sensor: [0, 0, 0], typical: [4.5, 1.8, 1.5] });
    if (typeof fit === "string") throw new Error(fit);
    close(fit.box.center, truth.center, 0.15);
    close(fit.box.size, truth.size, 0.15);
  });

  it("puts the front where the traffic on that side of the street goes", () => {
    const sensor = [0, 0, 0] as const;
    const known = [car(8, -4, 2), car(-6, 5, 181)]; // both have the sensor on their left
    expect(facing([14, 5], 3, { known, sensor })).toBe(-177);
    expect(facing([14, -4], 179, { known, sensor })).toBe(-1);
    // One in line with the sensor goes its way, and not the way of the last one.
    expect(facing([15, 0.3], 2, { known, sensor })).toBe(2);
  });

  it("does not turn a car along the slanting corner of its bumper", () => {
    const points = scene(car(-10, -5, 0));
    for (let y = -0.95; y <= 0.95; y += 0.05) {
      const bumper = 12 + (y < 0.2 ? 0.2 * y ** 2 : 0.25 * (y - 0.2));
      for (let z = 0.45; z < 1.1; z += 0.08) points.push([bumper, y, z]);
      // Its window and its roof
      for (let x = 13; x < 14.6; x += 0.1) if (Math.abs(y) < 0.7) points.push([x, y, 1.5]);
    }
    const cloud = parseCloud(file(points));
    const fit = fitObject(cloud, [12, 0, 1], { sensor: [0, 0, 0] });
    if (typeof fit === "string") throw new Error(fit);
    const off = Math.abs(fit.box.rotation[2]) % 90;
    expect(Math.min(off, 90 - off)).toBeLessThan(2);
  });

  it("keeps cars apart that are parked side by side", () => {
    const [first, second] = [car(10, 5, 90), car(12.4, 5, 90)];
    const standing = scene(second).filter(([x, , z]) => z! > 0.02 * x! + 0.2);
    const cloud = parseCloud(file([...scene(first), ...standing]));
    const seed = [11.5, 4, 1] as const;
    const sensor = [0, 0, 0] as const;
    for (const known of [{ taken: [first] }, { typical: first.size }]) {
      const fit = fitObject(cloud, seed, { sensor, ...known });
      if (typeof fit === "string") throw new Error(fit);
      close(fit.box.center, second.center, 0.15);
      close(fit.box.size, second.size, 0.15);
    }
  });

  it("finds a parked car in many scans added up, beside the trace of what drove past", () => {
    const parked = car(10, 5, 0);
    const [half, side] = [2.25, 0.9];
    // Somebody walked around it, so it has all its sides, and the ground is as thick as poses are off.
    const points = scene(parked).map(([x, y, z], i) => [x!, y!, z! + (i % 3) * 0.08]);
    for (let z = 0.1; z < 1.5; z += 0.1)
      for (let u = -1; u <= 1; u += 0.05)
        points.push([10 + half * u, 5 + side, 0.2 + z], [10 + half, 5 + side * u, 0.2 + z]);
    for (let x = 0; x < 20; x += 0.21)
      for (let y = 2; y < 9; y += 0.43)
        if (Math.abs(x - 10) > half || Math.abs(y - 5) > side) points.push([x, y, 0.02 * x + 0.9]);
    for (let x = 0; x < 20; x += 0.05)
      for (let z = 0.4; z < 1.4; z += 0.3) points.push([x, 5 + side + 0.25, 0.02 * x + z]);
    const cloud = parseCloud(file(points));
    expect(fitObject(cloud, [10, 5, 1], { sensor: null })).toBe("too large");
    const fit = fitObject(cloud, [10, 5, 1], { sensor: null, isAdded: true });
    if (typeof fit === "string") throw new Error(fit);
    close(fit.box.center, parked.center, 0.25);
    close(fit.box.size, parked.size, 0.3);
  });

  it("puts the usual box around the middle of a person", () => {
    const points = scene(car(-10, -5, 0));
    for (let z = 0.4; z < 1.9; z += 0.1)
      for (let turn = 0; turn < 6.2; turn += 0.3)
        points.push([12 + 0.22 * Math.cos(turn), 5 + 0.22 * Math.sin(turn), z]);
    const cloud = parseCloud(file(points));
    const fit = fitObject(cloud, [12, 5, 1.5], { sensor: [0, 0, 0], typical: [0.8, 0.7, 1.7] });
    if (typeof fit === "string") throw new Error(fit);
    close(fit.box.center, [12, 5, 1.09], 0.05);
    expect(fit.box.size).toEqual([0.8, 0.7, 1.7]);
  });

  it("tightens a rough box", () => {
    const truth = car(12, 5, 60);
    const cloud = parseCloud(file(scene(truth)));
    const rough: Box = { center: [12.2, 4.8, 1.1], size: [5, 2.1, 1.9], rotation: [0, 0, 68] };
    const box = refit(cloud, rough, [0, 0, 0])!;
    close(box.center, truth.center, 0.12);
    close(box.size, truth.size, 0.15);
  });

  it("means the nearest point where a click falls between the lines of a scan", () => {
    const [left, right] = [
      [0, 0, 0],
      [0.5, 0, 0],
    ];
    const cloud = parseCloud(file([left!, right!]));
    const asItIs = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const under = (x: number, wider?: number) =>
      pointUnder(cloud, asItIs, [x, 0], [0.05, 0.05], wider);
    expect(under(0.2)).toBeNull();
    expect(under(0.2, 3)).toBeNull();
    expect(under(0.2, 5)).toEqual(left);
    expect(under(0.3, 5)).toEqual(right);
  });

  it("says when there is nothing", () => {
    const cloud = parseCloud(file(scene(car(12, 5, 0))));
    expect(fitObject(cloud, [-10, -10, -0.2], { sensor: [0, 0, 0] })).toBe("nothing");
  });
});
