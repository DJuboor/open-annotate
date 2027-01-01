/**
 * From a box in every frame to few keyframes. Between two keyframes the editor moves a box evenly,
 * so a frame is only needed where that would be too far from where the object was seen.
 */
import type { Row } from "./run";
import type { Box } from "./tracker";

export interface Key {
  frame: number;
  /** While it is hidden: where it was seen last. */
  box: Box;
  hidden: boolean;
}

/**
 * How far an edge may be off, as a share of the width or the height of the box. With a twentieth,
 * the overlap with what people drew stays the same, and four of five keyframes go.
 */
const TOLERANCE = 0.05;

/** How far the edges are from an even movement between two boxes, as a share of its size. */
function offBy(from: Row, to: Row, { frame, box }: Row): number {
  const share = (frame - from.frame) / (to.frame - from.frame);
  const [x, y, w, h] = box!;
  const [ex, ey, ew, eh] = from.box!.map((v, i) => v + (to.box![i]! - v) * share);
  const across = Math.max(Math.abs(ex! - x), Math.abs(ex! + ew! - x - w)) / Math.max(w, 10);
  const down = Math.max(Math.abs(ey! - y), Math.abs(ey! + eh! - y - h)) / Math.max(h, 10);
  return Math.max(across, down);
}

/**
 * Boxes tremble a little from frame to frame, and each of those movements would need a keyframe.
 * So each box becomes the average of those around it, as far as the tolerance allows. The first and
 * the last one stay as they are.
 */
function calmed(boxes: readonly Box[]): Box[] {
  const edges = boxes.map(([x, y, w, h]) => [x, y, x + w, y + h]);
  return boxes.map(([, , w, h], i) => {
    const reach = Math.min(i, boxes.length - 1 - i, 3);
    const [x0, y0, x1, y1] = edges[i]!.map((edge, side) => {
      let sum = 0;
      for (let j = i - reach; j <= i + reach; j++) sum += edges[j]![side]!;
      const most = TOLERANCE * Math.max(side % 2 ? h : w, 1);
      return Math.min(edge + most, Math.max(edge - most, sum / (2 * reach + 1)));
    }) as [number, number, number, number];
    return [x0, y0, x1 - x0, y1 - y0];
  });
}

/** @param followed One after the other. Where it is not in view, its box is null. */
export function keyframesOf(followed: readonly Row[]): Key[] {
  const frames = [...followed];
  const stays = new Set<number>();
  const open: [number, number][] = [];
  // The first and the last frame of each time that it is in view.
  followed.forEach(({ box }, first) => {
    if (!box || followed[first - 1]?.box) return;
    let last = first;
    while (followed[last + 1]?.box) last += 1;
    stays.add(first).add(last);
    const calm = calmed(followed.slice(first, last + 1).map((f) => f.box!));
    for (const [i, box] of calm.entries()) frames[first + i] = { ...followed[first + i]!, box };
    if (last > first) open.push([first, last]);
  });
  for (let pair = open.pop(); pair; pair = open.pop()) {
    const [from, to] = pair;
    let [worst, most] = [-1, TOLERANCE];
    for (let i = from + 1; i < to; i++) {
      const off = offBy(frames[from]!, frames[to]!, frames[i]!);
      if (off > most) [worst, most] = [i, off];
    }
    if (worst < 0) continue;
    stays.add(worst);
    open.push([from, worst], [worst, to]);
  }
  const keys: Key[] = [];
  frames.forEach(({ frame, box }, i) => {
    if (box && stays.has(i)) {
      keys.push({ frame, box, hidden: false });
    } else if (!box && frames[i - 1]?.box && keys.length)
      keys.push({ ...keys.at(-1)!, frame, hidden: true });
  });
  return keys;
}
