import { afterEach, describe, expect, it, vi } from "vitest";
import type { Payloads } from "../types";
import { shapeAt, trackFrom, withKeyframe } from "../video/tracks";
import { type Box, carried, inverse, type Pose, placed, STILL } from "./cuboid";
import { follow, neededFrames } from "./follow";
import { openScans, type Scans } from "./scans";
import { car, file, scene } from "./testing";

type Cuboid = Payloads["cuboid"];

/** The sensor drives a meter per scan, and turns a little to the left. */
function pose(frame: number): Pose {
  const a = (frame * 2 * Math.PI) / 180;
  const [c, s] = [Math.cos(a), Math.sin(a)];
  return [c, -s, 0, frame, s, c, 0, 0, 0, 0, 1, 0];
}

/** A car that goes 1.2 m per scan on flat ground, in the world. */
const moving = (frame: number): Box => {
  const box = car(8 + 1.2 * frame, 4, 0);
  return { ...box, center: [box.center[0], 4, 0.75] };
};

const FRAMES = 6;

/** Opens a drive like the server makes it, and says which parts of the file were asked for. */
async function opened(frame = 0): Promise<{ scans: Scans; asked: (string | undefined)[] }> {
  const parts = Array.from({ length: FRAMES }, (_, i) =>
    file(scene(carried(moving(i), inverse(pose(i))), 0)),
  );
  const points = Array.from({ length: FRAMES }, (_, i) => [i, 0, i / 2]);
  parts.push(
    file(
      points,
      [0, 0, 0],
      points.map(([i]) => [i!, 0, i!]),
    ),
  );
  let at = 0;
  const places = parts.map((part) => {
    const place = { at, bytes: part.byteLength };
    at += part.byteLength;
    return place;
  });
  // The camera fires 50 ms after each scan, and between the scans 2 and 3 is one that nobody labels.
  const rows = places.slice(0, FRAMES).map((place, i) => ({
    ...place,
    ms: i * 200,
    pose: pose(i),
    pictures: {},
    shots: { front: { ms: i * 200 + 50, pose: pose(i + 0.25) } },
    ...(i === 2 && { between: [{ ...place, ms: 500, pose: pose(2.5) }] }),
  }));
  const camera = { width: 200, height: 100, matrix: STILL };
  const { at: start, bytes } = places.at(-1)!;
  const header = { fps: 5, scans: rows, cameras: { front: camera }, whole: [start, bytes] };
  const text = new TextEncoder().encode(JSON.stringify(header));
  const whole = new Uint8Array(8 + text.length + at);
  whole.set(new TextEncoder().encode("OADR"));
  new DataView(whole.buffer).setUint32(4, text.length, true);
  whole.set(text, 8);
  for (const [i, part] of parts.entries())
    whole.set(new Uint8Array(part), 8 + text.length + places[i]!.at);
  const asked: (string | undefined)[] = [];
  vi.stubGlobal("fetch", (_: string, init: { headers?: { range: string } }) => {
    const range = init.headers?.range;
    asked.push(range);
    const [from, to] = range?.match(/\d+/g)?.map(Number) ?? [0, whole.length - 1];
    const status = range ? 206 : 200;
    return Promise.resolve(new Response(whole.slice(from, to! + 1), { status }));
  });
  return { scans: await openScans("drive", frame).scans, asked };
}

afterEach(() => vi.unstubAllGlobals());

describe("a drive", () => {
  it("loads the scan of the address first, and the others alone", async () => {
    const { scans, asked } = await opened(4);
    expect([scans.count, scans.fps, scans.first.frame]).toEqual([FRAMES, 5, 4]);
    expect(asked).toHaveLength(2);
    const other = await scans.scan(1);
    await scans.scan(1);
    expect(asked).toHaveLength(3);
    expect(other.count).toBeGreaterThan(1000);
  });

  it("knows when a picture was taken, and where the scanner was then", async () => {
    const { scans } = await opened();
    expect([0, 3, 5].map((f) => scans.momentOf(f, "front"))).toEqual([0.25, 3.25, 5.25]);
    const way = scans.fromScan(3, "front");
    for (const point of [[10, 2, 0] as const, [-4, 7, 1] as const]) {
      const world = placed(pose(3), point);
      const expected = placed(inverse(pose(3.25)), world);
      expect(Math.hypot(...placed(way, point).map((v, i) => v - expected[i]!))).toBeLessThan(1e-9);
    }
  });

  it("counts the scans that nobody labels among those before and after one", async () => {
    const { scans } = await opened();
    const at = (f: number, most: number) => scans.beside(f, most).map((b) => b.pose[3]);
    expect([at(2, 1), at(3, 2), at(0, 1)]).toEqual([[1, 2.5], [2, 2.5, 4, 5], [1]]);
  });

  it("loads all scans at once, each point with its scan and how high the scanner was", async () => {
    const { scans } = await opened();
    const cloud = await scans.whole();
    const first = Array.from({ length: cloud.count }, (_, i) => cloud.positions[i * 3]);
    expect(Array.from({ length: cloud.count }, (_, i) => cloud.seen![i * 3])).toEqual(first);
    expect([...cloud.base!]).toEqual(Array(FRAMES).fill(0));
  });

  it("moves a box in the world between keyframes, and saves it as its scans see it", async () => {
    const { scans } = await opened();
    const seen = (frame: number): Cuboid => {
      const { center, size, rotation } = carried(moving(frame), scans.toScan(frame));
      return { center: [...center], size: [...size], rotation: [...rotation] } as Cuboid;
    };
    const world = (frame: number) => carried(seen(frame), scans.toWorld(frame));
    const open = withKeyframe(trackFrom(0, world(0)), 5, { shape: world(5) });
    const saved = scans.close(open);
    expect((saved.keyframes[1]!.shape as Cuboid).center[0]).toBeCloseTo(seen(5).center[0], 2);
    const between = shapeAt(scans.open(saved), 3) as Cuboid;
    for (const i of [0, 1, 2]) expect(between.center[i]).toBeCloseTo(moving(3).center[i]!, 2);
  });
});

it("follows a car by its points, and needs few keyframes", async () => {
  const { scans } = await opened();
  const known = new Map([[0, moving(0)]]);
  const { boxes, lost } = await follow(scans, known, 0, FRAMES - 1);
  expect([boxes.size, lost]).toEqual([FRAMES - 1, null]);
  const path = new Map([[0, moving(0)]]);
  for (const [frame, box] of boxes) {
    const at = placed(scans.toWorld(frame), box.center);
    path.set(frame, carried(box, scans.toWorld(frame)));
    expect(Math.hypot(...at.map((v, i) => v - moving(frame).center[i]!))).toBeLessThan(0.15);
  }
  expect(neededFrames(path).length).toBeLessThan(FRAMES);
});
