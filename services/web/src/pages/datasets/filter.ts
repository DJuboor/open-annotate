/** Which items the browser shows, kept in the address so that it can be shared. */
import type { Changes } from "@/lib/address";
import { momentsOf } from "@/lib/days";
import type { ItemFilter } from "./words";

export type Scalar = string | number | boolean;
export type Range = [low: number | null, high: number | null];

/** Reads many values with one name, and one value. */
export interface Address {
  one: (name: string) => string | null;
  many: (name: string) => string[];
}

/** Fields may have any name, so a condition on one is a JSON list that starts with it. */
export function read<T>(conditions: string[]): Record<string, T> {
  const found: Record<string, T> = {};
  for (const written of conditions) {
    try {
      const [field, ...rest] = JSON.parse(written);
      if (typeof field === "string" && rest.length) found[field] = rest as T;
    } catch {
      // Somebody edited the address by hand.
    }
  }
  return found;
}

/** The change that puts a condition on a field, or takes it away. */
export const change =
  (field: string, value: Scalar[] | Range | null) =>
  (now: string[]): string[] => {
    const { [field]: _, ...others } = read<unknown[]>(now);
    const all = value?.length ? { ...others, [field]: value } : others;
    return Object.entries(all).map(([f, v]) => JSON.stringify([f, ...v]));
  };

const PROJECT = /^(not:)?([0-9a-f-]{36})$/;

export function readFilter(address: Address, now = Date.now()): ItemFilter {
  const project = address.one("project");
  const [, not, id] = project?.match(PROJECT) ?? [];
  const { since, until } = momentsOf(address.one("added"), now);
  const parts: ItemFilter = {
    q: address.one("q"),
    tags: address.many("tag"),
    without_tags: address.many("without"),
    modality: address.one("kind") as ItemFilter["modality"],
    state: address.one("state") as ItemFilter["state"],
    metadata: read(address.many("is")),
    numbers: read(address.many("range")),
    signals: read(address.many("signal")),
    ...(id && { [not ? "not_in_project" : "in_project"]: id }),
    ...((project === "any" || project === "none") && { used: project === "any" }),
    added_after: since,
    added_before: until,
  };
  const isUsed = (v: unknown) =>
    v != null && v !== "" && (typeof v !== "object" || Object.keys(v as object).length > 0);
  return Object.fromEntries(Object.entries(parts).filter(([, v]) => isUsed(v)));
}

/** Takes every condition away. */
export const NO_FILTER: Changes = {
  ...{ q: null, tag: null, without: null, kind: null, state: null, is: null, range: null },
  ...{ signal: null, project: null, added: null, item: null },
};
