/** Small changes to a template before a project starts with it. The designer does the rest. */
import type { Schemas } from "@/api/client";
import { markable } from "@/lib/labels";
import { KINDS_OF, WORDS } from "@/pages/schemas/edits";
import type { Modality } from "@/ui";

type Schema = Schemas["LabelSchema"];
type Tags = Schemas["SelectionTags"];
type ObjectClass = Schemas["ObjectClass"];

export const COLORS = [
  "#0072B2",
  "#E69F00",
  "#009E73",
  "#D55E00",
  "#CC79A7",
  "#56B4E9",
  "#7C3AED",
  "#65A30D",
  "#DC2626",
  "#0F766E",
];

/** "Traffic light" → traffic-light, and never one that is taken. */
export function newId(name: string, taken: ReadonlySet<string>): string {
  const words = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .match(/[a-z0-9]+/g);
  const base = words?.join("-").slice(0, 56) || "class";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Adds classes that are marked in the same way as the first one. */
export function addClasses(schema: Schema, names: string[], like: ObjectClass): Schema {
  const classes = [...(schema.classes ?? [])];
  const taken = new Set(
    [...classes, ...(schema.questions ?? []), ...(schema.relations ?? [])].map((x) => x.id),
  );
  for (const name of names) {
    if (classes.some((c) => c.name.toLowerCase() === name.toLowerCase())) continue;
    const id = newId(name, taken);
    taken.add(id);
    const color =
      COLORS.find((c) => classes.every((x) => x.color.toUpperCase() !== c)) ??
      COLORS[classes.length % COLORS.length]!;
    classes.push({
      id,
      name,
      color,
      kinds: like.kinds,
      attributes: like.attributes,
      skeleton: like.skeleton,
    });
  }
  return { ...schema, classes };
}

/** What the first class is like where no template says it. */
export const usualClass = (modality: Modality): ObjectClass => ({
  id: "",
  name: "",
  color: COLORS[0]!,
  kinds: KINDS_OF[modality].slice(0, 1),
  ...(modality === "document" && { attributes: [WORDS] }),
});

/** Gives a class another name or color. Its id stays, so nothing that refers to it changes. */
export const changeClass = (
  schema: Schema,
  id: string,
  change: Partial<Pick<ObjectClass, "name" | "color">>,
): Schema => ({
  ...schema,
  classes: schema.classes?.map((c) => (c.id === id ? { ...c, ...change } : c)),
});

/** Answers to choose from. Those that were there before stay as they are. */
function optionsFrom(answers: string[], before: Schemas["Option"][] = []): Schemas["Option"][] {
  const taken = new Set(before.map((o) => o.id));
  return [...new Set(answers)].map((name) => {
    const same = before.find((o) => o.name === name);
    if (same) return same;
    const id = newId(name, taken);
    taken.add(id);
    return { id, name };
  });
}

/** "1 to 5" is a scale, of up to 11 steps. */
function scaleIn(answers: string[]): { min: number; max: number } | undefined {
  const found = answers.length === 1 && /^(\d+) *(?:to|-|–) *(\d+)$/i.exec(answers[0]!);
  const [min, max] = found ? [Number(found[1]), Number(found[2])] : [0, 0];
  return max > min && max - min <= 10 ? { min, max } : undefined;
}

/** The answers as they are written down here: "Sun, Rain", "1 to 5", or none for yes and no. */
export function writtenAnswers(question: Schemas["Question"]): string | null {
  const { type, options = [], min, max } = question;
  if (type === "rating") return `${min ?? 1} to ${max ?? 5}`;
  const isWritten = type === "select" || type === "multiselect" || type === "boolean";
  return isWritten ? options.map((o) => o.name).join(", ") : null;
}

/**
 * Asks a question in other words, or with other answers. Without any answers it is yes or no. In
 * other words it is another question, so the explanation of the old one goes.
 */
export function changeQuestion(
  schema: Schema,
  id: string,
  title: string,
  answers: string[] | null,
): Schema {
  const questions = schema.questions ?? [];
  const before = questions.find((q) => q.id === id);
  if (!before) return schema;
  const words = title === before.title ? {} : { title, help: null };
  if (!answers || writtenAnswers(before) === null)
    return { ...schema, questions: questions.map((q) => (q.id === id ? { ...q, ...words } : q)) };
  const scale = scaleIn(answers);
  const options = scale ? [] : optionsFrom(answers, before.options);
  const type = scale
    ? "rating"
    : !options.length
      ? "boolean"
      : before.type === "multiselect"
        ? "multiselect"
        : "select";
  const can = (value: unknown) =>
    scale
      ? Number(value) >= scale.min && Number(value) <= scale.max
      : type === "boolean"
        ? typeof value === "boolean"
        : options.some((o) => o.id === value);
  return {
    ...schema,
    questions: questions.map((q) => {
      if (q.id === id)
        return {
          ...{ ...q, ...words, type, options, stop_after: q.stop_after?.filter((o) => can(o)) },
          ...(scale ?? { min: null, max: null }),
        };
      if (q.show_if?.field !== id) return q;
      // What waited only for answers that are gone is asked always, so that it is not lost.
      const any_of = q.show_if.any_of.filter(can);
      return { ...q, show_if: any_of.length ? { ...q.show_if, any_of } : null };
    }),
  };
}

/** Adds a question about the whole item: with answers to choose from, a scale, or yes and no. */
export function addQuestion(schema: Schema, title: string, answers: string[]): Schema {
  const known = [
    ...(schema.classes ?? []),
    ...(schema.questions ?? []),
    ...(schema.relations ?? []),
  ];
  const scale = scaleIn(answers);
  const question = {
    id: newId(title, new Set(known.map((x) => x.id))),
    title,
    required: true,
    ...(scale
      ? { type: "rating" as const, ...scale }
      : answers.length
        ? { type: "select" as const, options: optionsFrom(answers) }
        : { type: "boolean" as const }),
  };
  return { ...schema, questions: [...(schema.questions ?? []), question] };
}

/** Stands for the id of a template when a schema begins with the tags of the data. */
export const TAGS = "tags";

/** A question that begins with the tags of the data. People choose one unless items have two. */
export const schemaFromTags = (tags: Tags, modality: Modality): Schema =>
  fitTogether(questionFor(tags, modality), tags, modality);

/** Whether these are the folders that the items are in, as in "cat/". */
export const areFolders = ({ tags: [first] }: Tags) => !!first?.[0].endsWith("/");
const nameOf = (tag: string) => tag.replace(/\/$/, "");

function questionFor({ tags }: Tags, modality: Modality): Schema {
  const title =
    modality === "image" || modality === "video" || modality === "volume"
      ? "What does it show?"
      : "What is it about?";
  const names = tags.map(([tag]) => nameOf(tag));
  return addQuestion({}, title, names);
}

/** Lets people choose several answers only while two of them are tags of the same item. */
export function fitTogether(schema: Schema, tags: Tags, modality: Modality): Schema {
  const [question, ...others] = schema.questions ?? [];
  if (!question?.options?.length) return schema;
  const answers = answersFromTags(tags, modality, schema);
  const type = tags.together.some(([a, b]) => answers[a] && answers[b]) ? "multiselect" : "select";
  return { ...schema, questions: [{ ...question, type }, ...others] };
}

/**
 * Which answer each tag stands for, as far as the schema still has it. An answer that is new in
 * the place of a tag is that tag in other words: "car_park" became "Parking".
 */
export function answersFromTags(
  tags: Tags,
  modality: Modality,
  schema: Schema,
): Record<string, string> {
  const [first] = questionFor(tags, modality).questions!;
  const before = first!.options!;
  const now = schema.questions?.find((q) => q.id === first!.id)?.options ?? [];
  const same = before.filter((o) => now.some(({ id, name }) => id === o.id && name === o.name));
  const kept = new Set(same.map((o) => o.name));
  /** What lies between those that are kept. */
  const between = (options: Schemas["Option"][]) => {
    const parts: Schemas["Option"][][] = [[]];
    for (const o of options) kept.has(o.name) ? parts.push([]) : parts.at(-1)!.push(o);
    return parts;
  };
  const others = between(now);
  const renamed = between(before).flatMap((gone, i) =>
    gone.length === others[i]?.length ? gone.map((o, n) => [o, others[i]![n]!] as const) : [],
  );
  const pairs = [...same.map((o) => [o, o] as const), ...renamed];
  const tagOf = new Map(tags.tags.map(([tag]) => [nameOf(tag), tag]));
  return Object.fromEntries(
    pairs.map(([before, o]) => [tagOf.get(before.name)!, `${first!.id}:${o.id}`]),
  );
}

/**
 * "bus, tram,, " → ["bus", "tram"], also with the commas of Japanese, Chinese and Arabic. A comma
 * in a name that is known does not end it.
 */
export function listed(text: string, known: string[] = []): string[] {
  const [comma, held] = [/,/g, "\u0000"];
  const whole = known.reduce((t, name) => t.replace(name, name.replace(comma, held)), text);
  return whole
    .split(/[,、，،\n]/)
    .map((n) => n.replaceAll(held, ",").trim())
    .filter(Boolean);
}

/** Removes a class with what refers to it. */
export function withoutClass(schema: Schema, id: string): Schema {
  const relations = (schema.relations ?? []).flatMap((r) => {
    const [source, target] = [r.source ?? [], r.target ?? []].map((ends) =>
      ends.filter((c) => c !== id),
    ) as [string[], string[]];
    // An empty list means any class, so a relation that loses its last one has to go.
    const lost = (r.source?.length && !source.length) || (r.target?.length && !target.length);
    return lost ? [] : [{ ...r, source, target }];
  });
  const left = (schema.classes ?? [])
    .filter((c) => c.id !== id)
    .map((c) => (c.parent === id ? { ...c, parent: null } : c));
  // A heading goes with the last class below it.
  const classes = left.filter((c) => c.kinds.length || left.some((x) => x.parent === c.id));
  return { ...schema, classes, relations: classes.length ? relations : [] };
}

/** Removes a question, and those that are asked only after it. */
export function withoutQuestion(schema: Schema, id: string): Schema {
  const gone = new Set([id]);
  const questions = schema.questions ?? [];
  for (let before = 0; before !== gone.size; ) {
    before = gone.size;
    for (const q of questions) if (q.show_if && gone.has(q.show_if.field)) gone.add(q.id);
  }
  return { ...schema, questions: questions.filter((q) => !gone.has(q.id)) };
}

export const isEmpty = (schema: Schema): boolean =>
  !schema.classes?.length && !schema.questions?.length;

/** Whether any class can be marked on this kind of data. Questions can be asked about all kinds. */
export function fitsData(schema: Schema, modality: Modality): boolean {
  const classes = markable(schema);
  return (
    !classes.length || classes.some((c) => c.kinds.some((k) => KINDS_OF[modality].includes(k)))
  );
}

/** Which template an item asks for. A medical image without slices is an X-ray or the like. */
export const templateFor = (item: Schemas["ItemView"]): string | undefined =>
  item.modality === "volume" && !item.frame_count
    ? "xray-findings"
    : item.modality === "series" && item.beside?.length && item.metadata.episode != null
      ? "robot-episodes"
      : item.modality === "chat" && item.content
        ? templateForChat(item.content)
        : undefined;

/** A chat has criteria of its own, answers to compare, sources, or steps of an agent. */
function templateForChat(chat: Schemas["ChatContent"]): string | undefined {
  if (chat.rubric?.length) return "prompt-rubric";
  if ((chat.responses?.length ?? 0) > 1) return "pairwise-preference";
  if (chat.context?.length) return "retrieval-groundedness";
  if (chat.messages?.some((m) => m.tool_calls?.length)) return "agent-trace";
}
