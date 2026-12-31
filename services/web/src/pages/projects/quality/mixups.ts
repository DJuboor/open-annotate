/** What two sides take for each other: classes, and answers to one question. */
import type { Schemas } from "@/api/client";

export type Mixup = Schemas["MixupOut"];
export type Use = Schemas["UseOut"];

/** Stands for a side that marked or answered nothing. */
export const NOTHING = "-";

/** A mix-up in the address: the question, or nothing for classes, and what each side said. */
export const keyOf = (m: Pick<Mixup, "question_id" | "a" | "b">): string =>
  [m.question_id ?? "", m.a, m.b].join("|");

/** A class or an answer in the address. */
export const saidKey = (u: Pick<Use, "question_id" | "id">): string =>
  [u.question_id ?? "", u.id].join("|");

/** Of 100 times that one side said it, how often the other said it too. null when nobody did. */
export const sharedOf = (u: Pick<Use, "a" | "b" | "both">): number | null =>
  u.a + u.b ? (2 * u.both) / (u.a + u.b) : null;

/** How often it was given by either side, counted once where both did. */
export const timesOf = (u: Pick<Use, "a" | "b" | "both">): number => u.a + u.b - u.both;

/** What both sides nearly always say in the same places, the most frequent first. */
export function alwaysSame(uses: Use[], times: number): Use[] {
  return uses.filter((u) => u.a >= times && (sharedOf(u) ?? 0) >= 0.98).sort((x, y) => y.a - x.a);
}

/**
 * The names of a matrix in an order that puts next to each other what is mixed up most, so the
 * cells that matter stand along its diagonal. Those that are never mixed up come last.
 */
export function neighbors(uses: Use[], mixups: Mixup[]): { mixed: Use[]; never: Use[] } {
  const known = new Map(uses.map((u) => [u.id, u]));
  const groupOf = new Map<string, string[]>();
  for (const m of mixups.toSorted((x, y) => y.count - x.count)) {
    if (!known.has(m.a) || !known.has(m.b)) continue;
    const a = groupOf.get(m.a) ?? [m.a];
    const b = groupOf.get(m.b) ?? [m.b];
    if (a === b) continue;
    const joined = [...a, ...b];
    for (const id of joined) groupOf.set(id, joined);
  }
  const mixed = [...new Set(groupOf.values())].flat().map((id) => known.get(id)!);
  const alone = mixups.flatMap((m) => [m.a, m.b]).filter((id) => known.has(id) && !groupOf.has(id));
  for (const id of new Set(alone)) mixed.push(known.get(id)!); // only mixed up with nothing
  const placed = new Set(mixed);
  return { mixed, never: uses.filter((u) => !placed.has(u)) };
}
