/** Changing label schemas: ids and what refers to them, order, and what people type or paste. */
import type { Schemas } from "@/api/client";
import type { Modality } from "@/ui";
import { nextColors } from "./colors";

export type LabelSchema = Schemas["LabelSchema"];
export type ObjectClass = Schemas["ObjectClass"];
export type Attribute = Schemas["Attribute"];
export type Question = Schemas["Question"];
export type RelationType = Schemas["RelationType"];
export type Skeleton = Schemas["Skeleton"];
export type Option = Schemas["Option"];
export type ShowIf = Schemas["ShowIf"];
export type Kind = Schemas["Kind"];

export type Part = "classes" | "questions" | "relations";
export type Thing = ObjectClass | Question | RelationType;
/** A schema with all of its lists. */
export type Full = Required<Omit<LabelSchema, "part_ms" | "lanes">> &
  Pick<LabelSchema, "part_ms" | "lanes">;

export const complete = (schema: LabelSchema | null | undefined): Full => ({
  classes: schema?.classes ?? [],
  questions: schema?.questions ?? [],
  relations: schema?.relations ?? [],
  ...(schema?.part_ms && { part_ms: schema.part_ms }),
  ...(schema?.lanes?.length && { lanes: schema.lanes }),
});

export const titleOf = (thing: Thing | Attribute | Option): string =>
  "title" in thing ? thing.title : thing.name;

// --- What can be marked on which data ----------------------------------------------------------

/** KINDS_OF in the server's labels.py says the same, and refuses projects that do not fit. */
export const KINDS_OF: Record<Modality, Kind[]> = {
  image: ["bbox", "polygon", "mask", "polyline", "keypoints", "table"],
  video: ["bbox", "polygon", "mask", "polyline", "keypoints", "segment"],
  audio: ["segment"],
  text: ["span"],
  document: ["bbox", "table", "polygon", "polyline"],
  chat: ["span"],
  pointcloud: ["cuboid"],
  series: ["segment"],
  volume: ["mask", "polygon", "bbox", "polyline", "keypoints"],
};

/** What a class on documents begins with: a field for the words in its boxes. */
export const WORDS: Attribute = { id: "text", name: "Text", type: "text" };

// --- Ids -----------------------------------------------------------------------------------------

/** A name in the form ids have, like slug() in the server's formats/names.py. */
export function idFor(name: string, taken: ReadonlySet<string>): string {
  const plain = name
    .normalize("NFKD")
    .replace(/[^\p{ASCII}]/gu, "")
    .replace(/[^a-zA-Z0-9.-]+/g, "_")
    .replace(/^[_.-]+|[_.-]+$/g, "")
    .slice(0, 56);
  const wanted = plain || "id";
  let id = wanted;
  for (let n = 2; taken.has(id); n++) id = `${wanted}_${n}`;
  return id;
}

/** The ids of all classes, questions and relations, which share one list of names. */
export const idsIn = (schema: Full): Set<string> =>
  new Set([...schema.classes, ...schema.questions, ...schema.relations].map((t) => t.id));

const swap = (list: string[] | undefined, from: string, to: string) =>
  list?.map((id) => (id === from ? to : id));

const redirect = <T extends { show_if?: ShowIf | null }>(field: T, from: string, to: string): T =>
  field.show_if?.field === from ? { ...field, show_if: { ...field.show_if, field: to } } : field;

/** Gives something another id, also where it is mentioned. */
export function changeId(schema: Full, part: Part, from: string, to: string): Full {
  const own = <T extends { id: string }>(list: T[]) =>
    list.map((t) => (t.id === from ? { ...t, id: to } : t));
  if (part === "questions") {
    return { ...schema, questions: own(schema.questions).map((q) => redirect(q, from, to)) };
  }
  if (part === "relations") return { ...schema, relations: own(schema.relations) };
  return {
    ...schema,
    classes: own(schema.classes).map((c) => {
      if (c.parent !== from && c.within !== from) return c;
      const follow = (id: string | null | undefined) => (id === from ? to : id);
      return { ...c, parent: follow(c.parent), within: follow(c.within) };
    }),
    relations: schema.relations.map((r) => ({
      ...r,
      source: swap(r.source, from, to),
      target: swap(r.target, from, to),
    })),
  };
}

/**
 * Lets the id of an entry follow its name, as long as nobody labeled with it.
 * Works on options and attributes, whose conditions are inside of the same list.
 */
export function settleIds<T extends (Attribute | Option) & { show_if?: ShowIf | null }>(
  list: T[],
  published: ReadonlySet<string>,
): { list: T[]; moved: Map<string, string> } {
  const taken = new Set(list.map((t) => t.id));
  const moved = new Map<string, string>();
  let next = list;
  for (const entry of list) {
    if (published.has(entry.id) || !entry.name.trim()) continue;
    taken.delete(entry.id);
    const id = idFor(entry.name, taken);
    taken.add(id);
    if (id === entry.id) continue;
    moved.set(entry.id, id);
    next = next.map((t) => redirect(t.id === entry.id ? { ...t, id } : t, entry.id, id));
  }
  return { list: next, moved };
}

/** Conditions that wait for an option go on waiting for it when its id changes. */
export const moveValues = <T extends { show_if?: ShowIf | null }>(
  fields: T[],
  field: string,
  moved: ReadonlyMap<string, string>,
): T[] =>
  fields.map((f) =>
    f.show_if?.field === field && moved.size
      ? {
          ...f,
          show_if: {
            field,
            any_of: f.show_if.any_of.map((v) => (typeof v === "string" && moved.get(v)) || v),
          },
        }
      : f,
  );

// --- Changing lists -----------------------------------------------------------------------------

/** Removes entries and every mention of them, so nothing is left that points to nowhere. */
export function without(schema: Full, part: Part, ids: ReadonlySet<string>): Full {
  const rest = <T extends { id: string }>(list: T[]) => list.filter((t) => !ids.has(t.id));
  const clear = <T extends { show_if?: ShowIf | null }>(q: T): T =>
    q.show_if && ids.has(q.show_if.field) ? { ...q, show_if: null } : q;
  if (part === "questions") return { ...schema, questions: rest(schema.questions).map(clear) };
  if (part === "relations") return { ...schema, relations: rest(schema.relations) };
  const parents = new Map(schema.classes.map((c) => [c.id, c.parent]));
  const uppers = new Map(schema.classes.map((c) => [c.id, c.within]));
  const left = (list: string[] | undefined) => list?.filter((id) => !ids.has(id));
  return {
    ...schema,
    classes: rest(schema.classes).map((c) => {
      let parent = c.parent;
      while (parent && ids.has(parent)) parent = parents.get(parent);
      const kept = parent === c.parent ? c : { ...c, parent: parent ?? null };
      let { within } = c;
      if (!within || !ids.has(within)) return kept;
      // Without the words in between, the sounds lie in the sentences.
      while (within && ids.has(within)) within = uppers.get(within);
      return { ...kept, within: within ?? null, fills: !!within && c.fills };
    }),
    // A relation that joined only these classes would now join any, which nobody meant.
    relations: schema.relations.flatMap((r) => {
      const [source, target] = [left(r.source), left(r.target)];
      const lost = (r.source?.length && !source?.length) || (r.target?.length && !target?.length);
      return lost ? [] : [{ ...r, source, target }];
    }),
  };
}

/** Moves entries before another one, or to the end. They keep their order. */
export function moveBefore<T extends { id: string }>(
  list: T[],
  ids: ReadonlySet<string>,
  before: string | null,
): T[] {
  const moving = list.filter((t) => ids.has(t.id));
  const rest = list.filter((t) => !ids.has(t.id));
  const at = before === null ? -1 : rest.findIndex((t) => t.id === before);
  return at < 0 ? [...rest, ...moving] : [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

/** Classes with children below their parent, the order in which annotators see them. */
export function treeOf(classes: ObjectClass[]): { item: ObjectClass; depth: number }[] {
  const known = new Set(classes.map((c) => c.id));
  const below = new Map<string | null, ObjectClass[]>();
  for (const c of classes) {
    const parent = c.parent && known.has(c.parent) ? c.parent : null;
    below.set(parent, [...(below.get(parent) ?? []), c]);
  }
  const rows: { item: ObjectClass; depth: number }[] = [];
  const seen = new Set<string>();
  const add = (parent: string | null, depth: number): void => {
    for (const item of below.get(parent) ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      rows.push({ item, depth });
      add(item.id, depth + 1);
    }
  };
  add(null, 0);
  // Classes that belong to each other in a circle are a mistake, but must not disappear.
  for (const item of classes) if (!seen.has(item.id)) rows.push({ item, depth: 0 });
  return rows;
}

/** A class and everything below it. */
export function familyOf(classes: ObjectClass[], ids: Iterable<string>): Set<string> {
  const family = new Set(ids);
  for (let before = -1; before !== family.size; ) {
    before = family.size;
    for (const c of classes) if (c.parent && family.has(c.parent)) family.add(c.id);
  }
  return family;
}

/** Makes a numbered group as large as this: "Speaker 1" to "Speaker 20", all alike but the color. */
export function numberUpTo(schema: Full, heading: string, count: number): Full {
  const own = schema.classes.filter((c) => c.parent === heading);
  const last = own.at(-1);
  if (!last || count < 1 || count === own.length) return schema;
  if (count < own.length) {
    const gone = familyOf(
      schema.classes,
      own.slice(count).map((c) => c.id),
    );
    return { ...schema, classes: schema.classes.filter((c) => !gone.has(c.id)) };
  }
  const taken = idsIn(schema);
  const name = last.name.replace(/\s*\d+$/, "");
  const colors = nextColors(
    own.map((c) => c.color),
    count - own.length,
  );
  const made = colors.map((color, i): ObjectClass => {
    const id = idFor(`${last.id.replace(/_?\d+$/, "")}_${own.length + i + 1}`, taken);
    taken.add(id);
    return { ...last, id, name: `${name} ${own.length + i + 1}`, color, description: null };
  });
  return { ...schema, classes: schema.classes.flatMap((c) => (c === last ? [c, ...made] : c)) };
}

/** Puts classes below another one, or questions into the group of one. They come last there. */
export function into(schema: Full, part: Part, ids: ReadonlySet<string>, target: string): Full {
  if (part === "questions") {
    const group = schema.questions.find((q) => q.id === target)?.group ?? target;
    const moved = schema.questions.map((q) => (ids.has(q.id) ? { ...q, group } : q));
    const last = moved.findLastIndex((q) => q.group === group && !ids.has(q.id));
    const next = moved.slice(last + 1).find((q) => !ids.has(q.id));
    return { ...schema, questions: last < 0 ? moved : moveBefore(moved, ids, next?.id ?? null) };
  }
  if (part === "relations" || familyOf(schema.classes, ids).has(target)) return schema;
  const moved = topOf(schema.classes, ids, (c) => ({ ...c, parent: target }));
  return { ...schema, classes: moveBefore(moved, ids, null) };
}

/** Changes those of the chosen classes whose parent is not chosen as well. */
const topOf = (
  classes: ObjectClass[],
  ids: ReadonlySet<string>,
  edit: (c: ObjectClass) => ObjectClass,
): ObjectClass[] =>
  classes.map((c) => (ids.has(c.id) && !(c.parent && ids.has(c.parent)) ? edit(c) : c));

/** One level in: below what stands above it, or into the group above it. */
export function indent(schema: Full, part: Part, ids: ReadonlySet<string>): Full {
  if (part === "questions") {
    const above = schema.questions[schema.questions.findIndex((q) => ids.has(q.id)) - 1];
    return above?.group ? into(schema, part, ids, above.id) : schema;
  }
  if (part === "relations") return schema;
  const rows = treeOf(schema.classes);
  const at = rows.findIndex((r) => ids.has(r.item.id));
  const above = rows.slice(0, at).findLast((r) => r.depth <= rows[at]!.depth);
  return above && above.depth === rows[at]!.depth ? into(schema, part, ids, above.item.id) : schema;
}

/** One level out: next to what it belonged to, or behind its group. */
export function outdent(schema: Full, part: Part, ids: ReadonlySet<string>): Full {
  if (part === "questions") {
    const { questions } = schema;
    const group = questions.find((q) => ids.has(q.id))?.group;
    if (!group) return schema;
    const last = questions.findLastIndex((q) => q.group === group && !ids.has(q.id));
    const next = questions.slice(last + 1).find((q) => !ids.has(q.id));
    const moved = questions.map((q) => (ids.has(q.id) ? { ...q, group: null } : q));
    return { ...schema, questions: last < 0 ? moved : moveBefore(moved, ids, next?.id ?? null) };
  }
  if (part === "relations") return schema;
  const { classes } = schema;
  const parent = classes.find((c) => c.id === classes.find((d) => ids.has(d.id))?.parent);
  if (!parent) return schema;
  const next = classes.slice(classes.indexOf(parent) + 1).find((c) => !ids.has(c.id));
  const moved = topOf(classes, ids, (c) => ({ ...c, parent: parent.parent ?? null }));
  return { ...schema, classes: moveBefore(moved, ids, next?.id ?? null) };
}

// --- New things from what people type or paste ---------------------------------------------------

export interface NewName {
  name: string;
  /** The position of its parent in the list, for classes that are indented below another. */
  parent?: number;
  color?: string;
  /** None at all make it a heading. */
  kinds?: Kind[];
}

/** What stands between names in one line, also on Japanese, Chinese and Arabic keyboards. */
const BETWEEN = /[,、，،;；؛\t]/;

/** Names from lines of text. Indented lines belong to the line above them. */
export function namesIn(text: string): NewName[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const single = lines.length === 1 && BETWEEN.test(text.trim());
  const parts = single ? text.trim().split(BETWEEN) : lines;
  const found: (NewName & { depth: number })[] = [];
  for (const line of parts) {
    const depth = single ? 0 : line.replace(/\t/g, "    ").search(/\S/);
    const color = /#[0-9a-f]{6}\b/i.exec(line)?.[0].toUpperCase();
    const name = line
      .replace(/#[0-9a-f]{6}\b/i, "")
      .trim()
      .replace(/^(?:[-*•]|\d+[.):])\s+(?=\S)/, "")
      .replace(/^["']|["',;]+$/g, "")
      .trim();
    if (!name) continue;
    let parent: number | undefined;
    for (let i = found.length - 1; i >= 0; i--) {
      if (found[i]!.depth < depth) {
        parent = i;
        break;
      }
    }
    found.push({ name, depth, ...(parent !== undefined && { parent }), ...(color && { color }) });
  }
  return found.map(({ depth: _, ...entry }) => entry);
}

/** Adds classes. Those whose name is there already are left out. */
export function addClasses(
  schema: Full,
  names: (NewName & { skeleton?: Skeleton })[],
  kinds: Kind[],
): { schema: Full; added: string[] } {
  const taken = idsIn(schema);
  const byName = new Map(schema.classes.map((c) => [c.name.toLowerCase(), c.id]));
  const colors = nextColors(
    [...schema.classes.map((c) => c.color), ...names.map((n) => n.color)],
    names.filter((n) => !n.color).length,
  );
  const ids: string[] = [];
  const added: ObjectClass[] = [];
  for (const { name, parent, color, skeleton, kinds: own = kinds } of names) {
    const known = byName.get(name.toLowerCase());
    if (known) {
      ids.push(known);
      continue;
    }
    const id = idFor(name, taken);
    taken.add(id);
    byName.set(name.toLowerCase(), id);
    ids.push(id);
    added.push({
      id,
      name,
      color: color ?? colors.shift()!,
      kinds: skeleton ? ["keypoints", ...own.filter((k) => k !== "keypoints")] : own,
      ...(parent !== undefined && { parent: ids[parent] }),
      ...(skeleton && { skeleton }),
    });
  }
  return {
    schema: { ...schema, classes: [...schema.classes, ...added] },
    added: added.map((c) => c.id),
  };
}

/** Options from names. */
export function optionsFrom(names: string[], old: Option[] = []): Option[] {
  const taken = new Set(old.map((o) => o.id));
  return names.map((name) => {
    const id = idFor(name, taken);
    taken.add(id);
    return { id, name };
  });
}

const SCALE = /^(.*?)[\s:,(]+(-?\d+)\s*(?:-|–|to|\.\.)\s*(-?\d+)\)?\s*(\?)?$/i;

type Answer = Pick<Question, "type" | "options" | "min" | "max">;

/**
 * Reads "Weather: sun, rain, snow", "Quality 1-5" or "Is it readable?" the way people write
 * them down, so one line is enough for most questions and attributes.
 */
export function readField(line: string): { name: string } & Answer {
  const text = line.trim();
  const choice = /^([^:：]+)[:：]\s*(\S.*)$/.exec(text);
  const names = (choice?.[2] ?? "")
    .split(/[,、，،;；؛|/]/)
    .map((o) => o.trim())
    .filter(Boolean);
  if (choice && names.length > 1) {
    const name = choice[1]!.trim();
    if (names.length === 2 && /^(yes|no)$/i.test(names[0]!) && /^(yes|no)$/i.test(names[1]!)) {
      return { name, type: "boolean" };
    }
    return { name, type: "select", options: optionsFrom(names) };
  }
  const scale = SCALE.exec(text);
  if (scale) {
    const [min, max] = [Number(scale[2]), Number(scale[3])];
    if (max > min && max - min <= 10) {
      return { name: `${scale[1]!.trim()}${scale[4] ?? ""}`, type: "rating", min, max };
    }
  }
  return { name: text, type: "boolean" };
}

/** Reads a criterion with its points, such as "+5 Names a source" or "Contains an error (-10)". */
export function readCriterion(line: string): { title: string; weight: number } {
  const text = line
    .trim()
    .replace(/−/g, "-")
    .replace(/^[*•]\s+/, "");
  const first = /^\(?([+-]?\d+(?:\.\d+)?)\)?\s*(?:points?|pts?)?\s*[:.)\t ]\s*(\S.*)$/i.exec(text);
  if (first) return { weight: Number(first[1]), title: first[2]!.trim() };
  const last = /^(.*\S)\s*[([]([+-]?\d+(?:\.\d+)?)\s*(?:points?|pts?)?[)\]]$/i.exec(text);
  if (last) return { weight: Number(last[2]), title: last[1]!.trim() };
  return { weight: 1, title: text };
}

/** Reads "works for: Person > Organization". Names that are no class are left out. */
export function readRelation(
  line: string,
  classes: ObjectClass[],
): Pick<RelationType, "name" | "source" | "target"> {
  const [, name, from, to] = /^(.*?)[:：]\s*(.*?)\s*(?:->|→|>)\s*(.*)$/.exec(line.trim()) ?? [];
  if (name === undefined) return { name: line.trim(), source: [], target: [] };
  const byName = new Map(classes.map((c) => [c.name.toLowerCase(), c.id]));
  const ids = (list: string) =>
    list.split(/[,、，،;；؛|]/).flatMap((n) => byName.get(n.trim().toLowerCase()) ?? []);
  return { name: name.trim(), source: ids(from!), target: ids(to!) };
}
