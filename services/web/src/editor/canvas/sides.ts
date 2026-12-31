/** The left and the right side of a skeleton. People mix them up more than anything else. */
import type { Payloads, Skeleton } from "../types";

type Joint = Pick<Skeleton["points"][number], "id" | "name">;
const SIDE = /(^|[^a-z])(left|right|l|r)(?![a-z])/i;
const OTHER: Record<string, string> = { left: "right", right: "left", l: "r", r: "l" };

/** The side that a joint is on by its id or its name, such as "left_knee". */
export function sideOf({ id, name }: Joint): "left" | "right" | null {
  const found = SIDE.exec(id)?.[2] ?? SIDE.exec(name)?.[2];
  return !found ? null : found.toLowerCase().startsWith("l") ? "left" : "right";
}

const mirrored = (text: string): string | null =>
  SIDE.test(text)
    ? text.toLowerCase().replace(SIDE, (_, before: string, side: string) => before + OTHER[side])
    : null;

/** Every joint that has a counterpart on the other side, with that one. */
function pairsOf({ points }: Skeleton): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const { id, name } of points) {
    const other = points.find(
      (p) => p.id.toLowerCase() === mirrored(id) || p.name.toLowerCase() === mirrored(name),
    );
    if (other) pairs.set(id, other.id);
  }
  return pairs;
}

/** A skeleton whose left joints are the right ones and the other way round, if it has any. */
export function swapped(
  data: Payloads["keypoints"],
  skeleton: Skeleton | null | undefined,
): Payloads["keypoints"] | null {
  const pairs = skeleton ? pairsOf(skeleton) : new Map<string, string>();
  const entries = Object.entries(data.points);
  if (!entries.some(([id]) => pairs.has(id))) return null;
  return {
    ...data,
    points: Object.fromEntries(entries.map(([id, p]) => [pairs.get(id) ?? id, p])),
  };
}
