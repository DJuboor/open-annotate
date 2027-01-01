/** Scans for tests. */
import { type Box, placeIn, pointOf } from "./cuboid";

/** The file the server makes, with these points. */
export function file(points: number[][], offset = [0, 0, 0], scans?: number[][]): ArrayBuffer {
  const ends = (pick: (...v: number[]) => number) =>
    [0, 1, 2].map((i) => points.reduce((m, p) => pick(m, p[i]!), points[0]![i]!));
  const header = {
    count: points.length,
    total: points.length,
    offset,
    intensity: true,
    scans: !!scans,
  };
  let json = JSON.stringify({ ...header, color: false, min: ends(Math.min), max: ends(Math.max) });
  json = json.padEnd(Math.ceil((json.length + 8) / 4) * 4 - 8);
  const buffer = new ArrayBuffer(8 + json.length + points.length * (scans ? 19 : 13));
  new Uint8Array(buffer).set(new TextEncoder().encode(`OAPC    ${json}`));
  new DataView(buffer).setUint32(4, json.length, true);
  new Float32Array(buffer, 8 + json.length, points.length * 3).set(points.flat());
  if (scans) new Uint16Array(buffer, 8 + json.length + points.length * 12).set(scans.flat());
  return buffer;
}

/** A box on sloping ground, seen from the origin: only the sides that face it have points. */
export function scene(box: Box, slope = 0.02): number[][] {
  const points: number[][] = [];
  const inside = (x: number, y: number) => {
    const [a, b] = placeIn(box, [x, y, box.center[2]]);
    return Math.abs(a) < box.size[0] / 2 && Math.abs(b) < box.size[1] / 2;
  };
  for (let x = -20; x < 30; x += 0.4)
    for (let y = -20; y < 20; y += 0.4) if (!inside(x, y)) points.push([x, y, slope * x]);
  const [l, w, h] = box.size.map((s) => s / 2) as [number, number, number];
  const from = placeIn(box, [0, 0, box.center[2]]);
  for (let t = -1; t <= 1; t += 0.05)
    for (let z = -h; z <= h; z += 0.1) {
      if (Math.abs(from[1]) > w) points.push([...pointOf(box, [t * l, Math.sign(from[1]) * w, z])]);
      if (Math.abs(from[0]) > l) points.push([...pointOf(box, [Math.sign(from[0]) * l, t * w, z])]);
    }
  return points;
}

export const car = (x: number, y: number, yaw: number): Box => ({
  center: [x, y, 0.02 * x + 0.75],
  size: [4.5, 1.8, 1.5],
  rotation: [0, 0, yaw],
});
