/**
 * Things that are named several times. Two labels that a relation with the meaning "same" joins
 * are one thing, and so is everything that such relations lead to. In which order somebody joined
 * them says nothing, so screens show the group and never its links.
 */
import { type Label, type LabelSchema, type Labels, newId } from "./types";

export type Link = Extract<Label, { kind: "relation" }>;

export interface Thing {
  /** Its labels, in the order of the text or as they were made. */
  readonly ids: readonly string[];
  /** Things are counted in the order of their first label. */
  readonly number: number;
}

const sameIds = (schema: LabelSchema): ReadonlySet<string> =>
  new Set(schema.relations?.flatMap((r) => (r.means === "same" ? [r.id] : [])));

/** The links that make a label the same as others. Without one, all of them. */
export function sameLinks(labels: Labels, schema: LabelSchema, of?: string): Link[] {
  const types = sameIds(schema);
  if (!types.size) return [];
  return [...labels.values()].filter(
    (l): l is Link =>
      l.kind === "relation" &&
      types.has(l.class_id) &&
      (of === undefined || l.data.source === of || l.data.target === of),
  );
}

const NONE: ReadonlyMap<string, Thing> = new Map();
const known = new WeakMap<Labels, ReadonlyMap<string, Thing>>();

/** What each label is a mention of. Labels that are the same as no other are left out. */
export function thingsIn(labels: Labels, schema: LabelSchema): ReadonlyMap<string, Thing> {
  let things = known.get(labels);
  if (!things) {
    const links = sameLinks(labels, schema);
    things = links.length ? grouped(labels, links) : NONE;
    known.set(labels, things);
  }
  return things;
}

function grouped(labels: Labels, links: readonly Link[]): ReadonlyMap<string, Thing> {
  const group = new Map<string, Set<string>>();
  for (const { data } of links) {
    const [a, b] = [data.source, data.target].map((id) => group.get(id) ?? new Set([id]));
    if (a === b || !a || !b) continue;
    for (const id of b) a.add(id);
    for (const id of a) group.set(id, a);
  }
  const ranks = new Map([...labels.keys()].map((id, i) => [id, i]));
  const place = (id: string): [string, number] => {
    const label = labels.get(id);
    return label?.kind === "span"
      ? [label.data.target ?? "", label.data.start]
      : ["", ranks.get(id) ?? 0];
  };
  const before = (a: string, b: string) => {
    const [[p, x], [q, y]] = [place(a), place(b)];
    return p.localeCompare(q, undefined, { numeric: true }) || x - y;
  };
  const all = [...new Set(group.values())].map((ids) => [...ids].sort(before));
  all.sort((a, b) => before(a[0]!, b[0]!));
  return new Map(
    all.flatMap((ids, i) => {
      const thing = { ids, number: i + 1 };
      return ids.map((id) => [id, thing] as const);
    }),
  );
}

export const linkOf = (class_id: string, source: string, target: string): Link => ({
  id: newId(),
  class_id,
  kind: "relation",
  data: { source, target },
  attributes: {},
  source: "human",
  confidence: null,
  edited: false,
});

/** The links that are missing for labels to be one thing. null when the schema has none for them. */
export function joining(
  labels: Labels,
  schema: LabelSchema,
  ids: readonly string[],
): Link[] | null {
  const things = thingsIn(labels, schema);
  const [first, ...others] = ids;
  const [links, seen] = [[] as Link[], new Set([first, ...(things.get(first!)?.ids ?? [])])];
  let last = first!;
  for (const id of others) {
    if (seen.has(id)) continue;
    const link = same(labels, schema, id, last) ?? same(labels, schema, last, id);
    if (!link) return null;
    links.push(link);
    for (const one of things.get(id)?.ids ?? [id]) seen.add(one);
    last = id;
  }
  return links;
}

function same(labels: Labels, schema: LabelSchema, source: string, target: string): Link | null {
  const fits = (allowed: readonly string[] | undefined, id: string) =>
    !allowed?.length || allowed.includes(labels.get(id)?.class_id ?? "");
  const type = schema.relations?.find(
    (r) => r.means === "same" && fits(r.source, source) && fits(r.target, target),
  );
  return type ? linkOf(type.id, source, target) : null;
}

/** What came before a label in an order comes before the one after it when it goes. */
export function closing(labels: Labels, schema: LabelSchema, without: string): Link[] {
  const links = [...labels.values()].filter((l) => l.kind === "relation") as Link[];
  return (schema.relations ?? []).flatMap(({ id, means }) => {
    if (means !== "order") return [];
    const before = links.find((l) => l.class_id === id && l.data.target === without);
    const after = links.find((l) => l.class_id === id && l.data.source === without);
    return before && after && before.data.source !== after.data.target
      ? [linkOf(id, before.data.source, after.data.target)]
      : [];
  });
}

/** The links that keep a thing together when one of its labels goes. */
export function bridges(labels: Labels, schema: LabelSchema, without: string): Link[] {
  const links = sameLinks(labels, schema, without);
  const ends = links.map(({ data }) => (data.source === without ? data.target : data.source));
  return ends.slice(1).map((id, i) => linkOf(links[i + 1]!.class_id, id, ends[i]!));
}
