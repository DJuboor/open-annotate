/**
 * What a selection in a dataset brings along to a new project. The picker of a project has fields
 * for the usual conditions; the others are kept, shown in words, and can be taken away.
 */
import type { Schemas } from "@/api/client";
import { date } from "@/lib/format";

type ItemFilter = Schemas["ItemFilter"];

const WITH_A_FIELD = new Set(["q", "tags", "metadata", "signals", "modality"]);

/** The filter in the address, or none when somebody edited it by hand. */
export function filterIn(written: string | null): ItemFilter {
  try {
    const filter = JSON.parse(written ?? "{}");
    return filter && typeof filter === "object" ? filter : {};
  } catch {
    return {};
  }
}

const between = ([low, high]: [number | null, number | null]): string =>
  low === null ? `up to ${high}` : high === null ? `from ${low}` : `${low} to ${high}`;

/** The conditions without a field of their own, in words. Empty when there are none. */
export function othersInWords(filter: ItemFilter): string {
  const parts = [
    filter.without_tags?.length && `not tagged ${filter.without_tags.join(", ")}`,
    ...Object.entries(filter.numbers ?? {}).map(([name, range]) => `${name} ${between(range)}`),
    filter.in_project && "in one project",
    filter.not_in_project && "not in one project",
    filter.used != null && (filter.used ? "in any project" : "in no project"),
    filter.added_after && `added since ${date(filter.added_after)}`,
    filter.added_before && `added before ${date(filter.added_before)}`,
    filter.state === "failed" && "could not be opened",
    filter.state === "processing" && "being prepared",
  ];
  return parts.filter(Boolean).join(", ");
}

export const withoutOthers = (filter: ItemFilter): ItemFilter =>
  Object.fromEntries(Object.entries(filter).filter(([name]) => WITH_A_FIELD.has(name)));
