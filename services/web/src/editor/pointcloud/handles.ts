/** What can be grabbed of a box in a view from one side. */
import { add, axesOf, type Box, dot, pointOf, pulled, turnedBy, type Vec } from "./cuboid";
import { type Lens, type Seen, SIDES, type Side } from "./eye";

export interface Handle {
  /** Which sides it pulls, in the axes of the box; null turns the box. */
  readonly pulls: Vec | null;
  readonly at: Seen;
}

const TURN_AWAY = 20; // pixels between the box and the handle that turns it

/** The handles of a box, those that are easiest to miss first. */
export function handlesOf(side: Side, box: Box, lens: Lens): Handle[] {
  const { right, up } = SIDES[side];
  const half = box.size.map((s) => s / 2) as unknown as Vec;
  const at = (a: number, b: number): [Vec, Vec] => {
    const pulls = [0, 0, 0];
    pulls[right[0]] = a * right[1];
    pulls[up[0]] = b;
    return [pulls as unknown as Vec, pulls.map((p, i) => p * half[i]!) as unknown as Vec];
  };
  const handles: Handle[] = [];
  const top = lens.toScreen(pointOf(box, at(0, 1)[1]))!;
  const middle = lens.toScreen(box.center)!;
  const far = Math.hypot(top[0] - middle[0], top[1] - middle[1]) || 1;
  const out = (far + TURN_AWAY) / far;
  handles.push({
    pulls: null,
    at: [middle[0] + (top[0] - middle[0]) * out, middle[1] + (top[1] - middle[1]) * out],
  });
  for (const [a, b] of [
    ...[-1, 1].flatMap((a) => [-1, 1].map((b) => [a, b] as const)),
    ...([
      [0, 1],
      [0, -1],
      [1, 0],
      [-1, 0],
    ] as const),
  ]) {
    const [pulls, place] = at(a, b);
    handles.push({ pulls, at: lens.toScreen(pointOf(box, place))! });
  }
  return handles;
}

/** The box after a handle was dragged. Everything is measured in the box as it was before. */
export function dragged(
  side: Side,
  box: Box,
  handle: Handle,
  lens: Lens,
  from: Seen,
  to: Seen,
  steps: boolean,
): Box {
  if (!handle.pulls) {
    const middle = lens.toScreen(box.center)!;
    const angle = (p: Seen) => (Math.atan2(middle[1] - p[1], p[0] - middle[0]) * 180) / Math.PI;
    const turn = angle(to) - angle(from);
    // The view from the side looks along its axis, the other two against it.
    const { turns } = SIDES[side];
    const by = turns === 1 ? -turn : turn;
    return turnedBy(box, turns, steps ? Math.round(by / 5) * 5 : Math.round(by * 10) / 10);
  }
  return pulled(box, handle.pulls, distance(side, box, lens, from, to));
}

/** How far the pointer went, along the axes of the box. */
export function distance(side: Side, box: Box, lens: Lens, from: Seen, to: Seen): Vec {
  const by = add(lens.ray(...to).from, lens.ray(...from).from, -1);
  const { right, up } = SIDES[side];
  return axesOf(box).map((axis, i) =>
    i === right[0] || i === up[0] ? dot(by, axis) : 0,
  ) as unknown as Vec;
}
