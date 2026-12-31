/** Where the points of a strip go, and which of them have room for their name. */

export interface Placed {
  /** The middle of the point, in pixels. y is 0 on the line and goes up and down from there. */
  x: number;
  y: number;
  /** Where its name starts, next to the point or above it, or null without room. */
  name: { x: number; y: number } | null;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const NAME_HEIGHT = 17;
/** About as wide as a letter of a caption is. Names that are a little shorter do no harm. */
export const LETTER = 6.6;
const GAP = 5;

const meet = (a: Box, b: Box): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * Puts points at their place on a line and moves those that would cover each other up or down.
 * The first points in the list get their name first, because they matter most.
 */
export function swarm(
  points: { x: number; name: string }[],
  { width, size, reach }: { width: number; size: number; reach: number },
): Placed[] {
  const step = size + 2;
  const taken: { x: number; y: number }[] = [];
  const order = points.map((_, i) => i).sort((a, b) => points[a]!.x - points[b]!.x);
  const ys: number[] = [];
  for (const i of order) {
    const { x } = points[i]!;
    const near = taken.filter((t) => Math.abs(t.x - x) < step);
    let y = 0;
    for (let n = 1; near.some((t) => Math.hypot(t.x - x, t.y - y) < step - 0.01); n++)
      y = (n % 2 ? -1 : 1) * Math.ceil(n / 2) * (step / 2);
    taken.push({ x, y });
    ys[i] = y;
  }
  // Very many at the same value stand closer together instead of leaving the chart.
  const highest = Math.max(...ys.map(Math.abs), 0);
  const squeeze = highest > reach ? reach / highest : 1;
  const placed: Placed[] = points.map((p, i) => ({ x: p.x, y: ys[i]! * squeeze, name: null }));
  const half = size / 2;
  const boxes: Box[] = placed.map(({ x, y }) => ({
    left: x - half,
    right: x + half,
    top: y - half,
    bottom: y + half,
  }));
  placed.forEach((p, i) => {
    const long = points[i]!.name.length * LETTER;
    const middle = NAME_HEIGHT / 2;
    const tries = [
      { x: p.x - long / 2, y: p.y - half - middle },
      { x: p.x - long / 2, y: p.y + half + middle },
      { x: p.x - half - GAP - long, y: p.y },
      { x: p.x + half + GAP, y: p.y },
    ];
    for (const at of tries) {
      const x = Math.min(Math.max(at.x, 0), Math.max(width - long, 0));
      const box = { left: x - 3, right: x + long + 3, top: at.y - middle, bottom: at.y + middle };
      const fits = Math.abs(at.y) + middle <= reach + NAME_HEIGHT * 2;
      if (!fits || boxes.some((other) => meet(box, other))) continue;
      boxes.push(box);
      p.name = { x, y: at.y };
      return;
    }
  });
  return placed;
}
