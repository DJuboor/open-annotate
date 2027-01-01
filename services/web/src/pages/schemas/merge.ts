/** Two people changed the same draft: put both changes together, and name what cannot be. */
import { type Full, type Part, type Thing, titleOf } from "./edits";

export interface Clash {
  part: Part;
  id: string;
  /** Null when that side removed it. */
  mine: Thing | null;
  theirs: Thing | null;
}

export interface Merged {
  /** Both changes together. Where they clash, mine. */
  schema: Full;
  clashes: Clash[];
  /** What the others did, in words. */
  news: string[];
}

const PARTS: Part[] = ["classes", "questions", "relations"];
const ONE: Record<Part, string> = {
  classes: "class",
  questions: "question",
  relations: "relation",
};

/** Whether two parts say the same, whatever the order of their fields and with defaults left out. */
export function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const said = Object.entries(v).filter(
      ([, x]) => x != null && x !== false && !(Array.isArray(x) && !x.length),
    );
    return Object.fromEntries(said.sort(([x], [y]) => (x < y ? -1 : 1)));
  }) ?? "null";

/** Which of the two orders to keep, with entries the other one has added at their place. */
function together(order: string[], others: string[]): string[] {
  const result = [...order];
  for (const [i, id] of others.entries()) {
    if (result.includes(id)) continue;
    const before = i > 0 ? result.indexOf(others[i - 1]!) : -1;
    result.splice(before + 1, 0, id);
  }
  return result;
}

export function merge(base: Full, mine: Full, theirs: Full): Merged {
  const clashes: Clash[] = [];
  const news: string[] = [];
  const schema = { ...mine };
  for (const part of PARTS) {
    const by = (side: Full) => new Map((side[part] as Thing[]).map((t) => [t.id, t]));
    const [old, here, there] = [by(base), by(mine), by(theirs)];
    const kept = new Map<string, Thing>();
    for (const id of new Set([...here.keys(), ...there.keys(), ...old.keys()])) {
      const [was, my, their] = [old.get(id), here.get(id), there.get(id)];
      const [iDid, theyDid] = [!same(was, my), !same(was, their)];
      const result = theyDid && !iDid ? their : my;
      if (result) kept.set(id, result);
      if (!theyDid || same(my, their)) continue;
      if (iDid) clashes.push({ part, id, mine: my ?? null, theirs: their ?? null });
      else news.push(change(part, was, their));
    }
    const ids = (side: Map<string, Thing>) => [...side.keys()];
    const iMoved = !same(
      ids(old),
      ids(here).filter((id) => old.has(id)),
    );
    const order = iMoved ? together(ids(here), ids(there)) : together(ids(there), ids(here));
    const list = order.flatMap((id) => kept.get(id) ?? []);
    Object.assign(schema, { [part]: list });
  }
  if (same(base.part_ms, mine.part_ms) && !same(base.part_ms, theirs.part_ms)) {
    schema.part_ms = theirs.part_ms;
    news.push("changed the length of a part");
  }
  if (same(base.lanes, mine.lanes) && !same(base.lanes, theirs.lanes)) {
    schema.lanes = theirs.lanes;
    news.push("changed the channels that are shown");
  }
  return { schema, clashes, news };
}

function change(part: Part, was: Thing | undefined, now: Thing | undefined): string {
  if (!was) return `added the ${ONE[part]} “${titleOf(now!)}”`;
  if (!now) return `removed the ${ONE[part]} “${titleOf(was)}”`;
  if (titleOf(was) !== titleOf(now)) return `renamed “${titleOf(was)}” to “${titleOf(now)}”`;
  return `changed “${titleOf(now)}”`;
}

const FIELDS: Record<string, string> = {
  name: "name",
  title: "wording",
  color: "color",
  kinds: "ways to mark it",
  parent: "parent class",
  within: "class that it lies in",
  fills: "whether it fills what it lies in",
  description: "description",
  attributes: "attributes",
  skeleton: "points",
  type: "kind of answer",
  scope: "what it is about",
  options: "options",
  min: "scale",
  max: "scale",
  required: "whether it is required",
  help: "help text",
  group: "group",
  weight: "weight",
  explain: "whether it asks for a reason",
  rewrites: "whether it is a better answer",
  show_points: "whether people see the points",
  show_if: "when it is shown",
  source: "where it starts",
  target: "where it ends",
};

/** What differs between two versions of the same thing, such as "color and attributes". */
export function differing({ mine, theirs }: Clash): string {
  if (!theirs) return "they removed it, you changed it";
  if (!mine) return "you removed it, they changed it";
  const [a, b] = [mine, theirs] as unknown as Record<string, unknown>[];
  const names = Object.entries(FIELDS)
    .filter(([field]) => !same(a![field] || null, b![field] || null))
    .map(([field, name]) =>
      IN_WORDS.has(field) ? `${name} (yours ${said(a![field])}, theirs ${said(b![field])})` : name,
    );
  return [...new Set(names)].join(", ");
}

const IN_WORDS = new Set(["name", "title", "description", "help", "group", "weight"]);
const said = (value: unknown) => (value == null || value === "" ? "empty" : `“${value}”`);

/** Takes over their version of what clashed. */
export function taking(schema: Full, clashes: Clash[]): Full {
  const next = { ...schema };
  for (const { part, id, theirs } of clashes) {
    const list = next[part] as Thing[];
    const at = list.findIndex((t) => t.id === id);
    const changed =
      at < 0
        ? theirs
          ? [...list, theirs]
          : list
        : list.flatMap((t) => (t.id === id ? (theirs ?? []) : t));
    Object.assign(next, { [part]: changed });
  }
  return next;
}
