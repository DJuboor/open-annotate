/**
 * From one map to another one of the same items, such as from voices to words.
 *
 * Each has its own points, and both have them in the order of the ids of their items. So when it is
 * known which points of each are on the other one too, the first of these is the same item on both,
 * and so is the second.
 */
import { queries } from "@/api/client";
import { type Bits, listBits, toBase64 } from "@/map/bits";
import type { Crossed } from "@/map/find";
import { foundOf, type Layer, type MapItem, type Points, type Scope } from "./data";
import { everything } from "./slices";

/** Some points of a map. */
export interface Some {
  mapId: string;
  bits: Bits;
}

type Sized = Pick<Points, "id" | "count">;

/** What is chosen on a map. */
export interface Choice {
  mapId: string;
  chosen: Bits | null;
  /** Where somebody chose it, and all of that. Not every item has to be on the other maps. */
  from?: Some;
}

/** The points of a map whose items are those at some points of another one. */
export async function sameItems(scope: Scope, mapId: string, { mapId: of, bits }: Some) {
  const filter = { points: { map_id: of, bits: toBase64(bits) } };
  return (await queries.fetchQuery(foundOf(scope, mapId, { filter }))).bits!;
}

/**
 * For each of some points the one of another map with the same item, or -1.
 *
 * @param here The points that are on the other map too.
 * @param there The points of the other map that are on this one.
 */
export function originsOf(count: number, here: Bits, there: Bits): Int32Array {
  const origins = new Int32Array(count).fill(-1);
  const [own, other] = [listBits(here), listBits(there)];
  // Somebody deleted an item between the two questions, so nobody knows which is which.
  if (own.length !== other.length) return origins;
  own.forEach((n, i) => {
    origins[n] = other[i]!;
  });
  return origins;
}

export async function cross(scope: Scope, from: Points, to: Sized): Promise<Crossed> {
  const all = (points: Sized) => ({ mapId: points.id, bits: everything(points.count) });
  const [here, there] = await Promise.all([
    sameItems(scope, to.id, all(from)),
    sameItems(scope, from.id, all(to)),
  ]);
  return { from, origins: originsOf(to.count, here, there) };
}

/** What is chosen, on another map. Nothing is forgotten that is not on that one. */
export async function carried(scope: Scope, mapId: string, choice: Choice): Promise<Choice> {
  const { chosen } = choice;
  const from = choice.from ?? (chosen && { mapId: choice.mapId, bits: chosen });
  if (!from) return { mapId, chosen: null };
  if (from.mapId === mapId) return { mapId, chosen: from.bits };
  return { mapId, chosen: await sameItems(scope, mapId, from), from };
}

/** What is known about items, with the points that they have on the new map. */
export function seeds(known: readonly MapItem[], origins: Int32Array): MapItem[] {
  const now = new Map<number, number>();
  origins.forEach((old, n) => {
    if (old >= 0) now.set(old, n);
  });
  return known.flatMap((item) => {
    const n = item.n === null ? undefined : now.get(item.n);
    return n === undefined ? [] : [{ ...item, n }];
  });
}

/** The numbers of the colors of named values. */
export type Colors = { by: string; of: ReadonlyMap<string, number> };

export const colorsOf = (layer: Layer): Colors => ({
  by: layer.by,
  of: new Map(
    layer.values.flatMap(({ value }, i) =>
      value === null ? [] : [[value, layer.colors?.[i] ?? i] as const],
    ),
  ),
});

/**
 * The same layer with the colors that its values had on the map before. The most frequent value is
 * the first one, and on each map that can be another.
 */
export function colored(layer: Layer, before: Colors): Layer {
  if (layer.by !== before.by) return layer;
  const taken = new Set(before.of.values());
  let next = 0;
  const colors = layer.values.map(({ value }) => {
    const known = value === null ? undefined : before.of.get(value);
    if (known !== undefined) return known;
    while (taken.has(next)) next += 1;
    taken.add(next);
    return next;
  });
  return { ...layer, colors };
}

/** Values that are singled out, as positions in the layer of another map. */
export const pickedIn = (layer: Layer, picked: ReadonlySet<number>, next: Layer) =>
  new Set(
    [...picked].flatMap((i) => {
      const at = next.values.findIndex(({ value }) => value === layer.values[i]?.value);
      return at < 0 ? [] : [at];
    }),
  );

/** The only point of a set, or null. */
export const onlyOne = (bits: Bits | null): number | null => (bits && listBits(bits)[0]) ?? null;
