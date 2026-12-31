/** Skeletons to start from, and what the drawing of points needs to know. Places go from 0 to 1. */
import { idFor, type Skeleton } from "./edits";

type Point = Skeleton["points"][number];
export type Placed = Point & { x: number; y: number };

/** Names with places, "left" and "right" as the person in the picture has them. */
type Drawn = [name: string, x: number, y: number][];

const PERSON: Drawn = [
  ["Nose", 0.5, 0.12],
  ["Left eye", 0.53, 0.09],
  ["Right eye", 0.47, 0.09],
  ["Left ear", 0.57, 0.11],
  ["Right ear", 0.43, 0.11],
  ["Left shoulder", 0.62, 0.25],
  ["Right shoulder", 0.38, 0.25],
  ["Left elbow", 0.69, 0.39],
  ["Right elbow", 0.31, 0.39],
  ["Left wrist", 0.73, 0.52],
  ["Right wrist", 0.27, 0.52],
  ["Left hip", 0.58, 0.54],
  ["Right hip", 0.42, 0.54],
  ["Left knee", 0.59, 0.74],
  ["Right knee", 0.41, 0.74],
  ["Left ankle", 0.6, 0.94],
  ["Right ankle", 0.4, 0.94],
];
// As in COCO, so that models trained on it and its files fit.
const PERSON_LINES =
  "15-13 13-11 16-14 14-12 11-12 5-11 6-12 5-6 5-7 6-8 7-9 8-10 1-2 0-1 0-2 1-3 2-4 3-5 4-6";

const FINGERS: [string, [number, number][]][] = [
  [
    "Thumb",
    [
      [0.33, 0.8],
      [0.22, 0.68],
      [0.14, 0.57],
      [0.07, 0.48],
    ],
  ],
  [
    "Index finger",
    [
      [0.34, 0.5],
      [0.3, 0.34],
      [0.28, 0.23],
      [0.26, 0.13],
    ],
  ],
  [
    "Middle finger",
    [
      [0.48, 0.47],
      [0.47, 0.29],
      [0.47, 0.17],
      [0.47, 0.06],
    ],
  ],
  [
    "Ring finger",
    [
      [0.61, 0.5],
      [0.63, 0.34],
      [0.65, 0.22],
      [0.66, 0.12],
    ],
  ],
  [
    "Little finger",
    [
      [0.73, 0.57],
      [0.79, 0.44],
      [0.83, 0.35],
      [0.86, 0.26],
    ],
  ],
];
const THUMB = ["base", "knuckle", "joint", "tip"];
const FINGER = ["knuckle", "middle joint", "last joint", "tip"];
const HAND: Drawn = [
  ["Wrist", 0.5, 0.94],
  ...FINGERS.flatMap(([finger, places]) =>
    places.map(([x, y], i): Drawn[number] => {
      const joints = finger === "Thumb" ? THUMB : FINGER;
      return [`${finger} ${joints[i]}`, x, y];
    }),
  ),
];
const HAND_LINES = [0, 1, 2, 3, 4]
  .flatMap((f) => [0, 1, 2, 3].map((i) => `${i ? f * 4 + i : 0}-${f * 4 + i + 1}`))
  .join(" ");

const FACE: Drawn = [
  ["Left eye", 0.66, 0.38],
  ["Right eye", 0.34, 0.38],
  ["Nose", 0.5, 0.56],
  ["Left mouth corner", 0.63, 0.74],
  ["Right mouth corner", 0.37, 0.74],
];

const from = (drawn: Drawn, lines: string): Skeleton => {
  const points = drawn.map(([name, x, y]) => ({
    id: idFor(name.toLowerCase(), new Set()),
    name,
    x,
    y,
  }));
  const edges = lines
    .split(" ")
    .filter(Boolean)
    .map((l) => l.split("-").map((i) => points[Number(i)]!.id) as [string, string]);
  return { points, edges };
};

export const PRESETS: { name: string; note: string; make: () => Skeleton }[] = [
  { name: "Person", note: "17 points", make: () => from(PERSON, PERSON_LINES) },
  { name: "Hand", note: "21 points", make: () => from(HAND, HAND_LINES) },
  { name: "Face", note: "5 points", make: () => from(FACE, "") },
];

/**
 * Points with a place to draw them. Those that never got one take that of a point with the same
 * name in a common skeleton, and otherwise stand in a circle.
 */
export function placed(points: Point[]): Placed[] {
  if (points.every((p) => p.x != null && p.y != null)) return points as Placed[];
  const known = new Map(
    [...PERSON, ...HAND, ...FACE].reverse().map(([name, x, y]) => [name.toLowerCase(), { x, y }]),
  );
  const guess = points.map((p) => known.get(p.name.toLowerCase().replaceAll("_", " ")));
  const all = guess.every(Boolean);
  return points.map((p, i) => {
    const turn = (i / points.length) * 2 * Math.PI - Math.PI / 2;
    const circle = { x: 0.5 + 0.38 * Math.cos(turn), y: 0.5 + 0.38 * Math.sin(turn) };
    const { x, y } = p.x != null && p.y != null ? { x: p.x, y: p.y } : (all && guess[i]) || circle;
    return { ...p, x: round(x), y: round(y) };
  });
}

export const round = (n: number): number => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;

const other = (name: string): string | null => {
  const swapped = name.replace(/\b(left|right)\b/i, (side) => {
    const to = side.toLowerCase() === "left" ? "right" : "left";
    return side[0] === side[0]!.toUpperCase() ? to[0]!.toUpperCase() + to.slice(1) : to;
  });
  return swapped === name ? null : swapped;
};

const joined = (edges: [string, string][], a: string, b: string): boolean =>
  edges.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

/** Connects two points, or takes the line between them away. */
export function toggleLine(skeleton: Skeleton, a: string, b: string): Skeleton {
  const edges = skeleton.edges ?? [];
  if (a === b) return skeleton;
  return {
    ...skeleton,
    edges: joined(edges, a, b)
      ? edges.filter(([x, y]) => !((x === a && y === b) || (x === b && y === a)))
      : [...edges, [a, b]],
  };
}

/**
 * Adds the other side of every point that is called left or right, with its lines. The points
 * themselves stay where they are.
 */
export function mirrored(skeleton: Skeleton): { skeleton: Skeleton; added: number } {
  const points = placed(skeleton.points);
  const taken = new Set(points.map((p) => p.id));
  const byName = new Map(points.map((p) => [p.name.toLowerCase(), p.id]));
  const twin = new Map<string, string>();
  const list: Placed[] = [];
  let added = 0;
  for (const p of points) {
    list.push(p);
    const name = other(p.name);
    if (!name) continue;
    const known = byName.get(name.toLowerCase());
    if (known) {
      twin.set(p.id, known);
      continue;
    }
    const id = idFor(name.toLowerCase(), taken);
    taken.add(id);
    twin.set(p.id, id);
    list.push({ ...p, id, name, x: round(1 - p.x) });
    added++;
  }
  const edges = [...(skeleton.edges ?? [])];
  for (const [a, b] of skeleton.edges ?? []) {
    const [c, d] = [twin.get(a) ?? a, twin.get(b) ?? b];
    if (c !== d && !joined(edges, c, d)) edges.push([c, d]);
  }
  return { skeleton: { points: list, edges }, added };
}

/** Whether mirroring would add something. */
export const oneSided = (skeleton: Skeleton): boolean => mirrored(skeleton).added > 0;
