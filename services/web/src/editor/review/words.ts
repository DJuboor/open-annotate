/** What a review asks, in the fewest words that tell what people said apart. */
import { createContext, use, useMemo } from "react";
import { clock } from "@/lib/format";
import { numberedClasses, partOf } from "@/lib/labels";
import { inWords } from "../chat/others";
import { useEditor } from "../context";
import { key } from "../required";
import { isTrack, type Label, type LabelSchema } from "../types";
import { msOf, partsOf } from "../video/tracks";
import type { Review } from "./review";
import type { Dispute } from "./versions";

/** What an item calls its parts, the responses in it, and a label of words in it. */
export interface Calls {
  partOf: (target: string) => string;
  letterOf: (response: string) => string;
  /** The two responses that a comparison is about. */
  compared: readonly [string, string];
  quote: (label: Label) => string;
  /** What is asked, where the item brings its own words for it, such as criteria. */
  askedAs: (key: string) => string | undefined;
}
export const CALLS: Calls = {
  partOf,
  letterOf: (response) => response,
  compared: ["A", "B"],
  quote: () => "",
  askedAs: () => undefined,
};
export const CallsContext = createContext(CALLS);

export interface Version {
  /** null where only who said it tells it from the others, such as two outlines. */
  text: string | null;
  color?: string | null;
}

interface Thing {
  name: string;
  color?: string | null;
}

export interface Worded {
  /** Empty where the question is only whether the thing is there. */
  title: string;
  /** Explains the title. */
  help?: string | null;
  /** The thing that it is about, or the part of a chat. */
  thing: Thing | null;
  /** The other end of a relation. */
  to: Thing | null;
  /** In the order of Dispute.said. */
  versions: Version[];
  /** What the labels have instead of any of them, or null. */
  own: Version | null;
}

const PLACES: Partial<Record<Label["kind"], string>> = {
  bbox: "Box",
  cuboid: "Box",
  table: "Table",
  keypoints: "Points",
  polyline: "Line",
  segment: "Time",
  span: "Words",
};
const DETAILS: Record<string, string> = {
  front: "Front",
  hidden: "Hidden",
  over_time: "Over time",
};

/** Puts a question and the answers to it into words. */
export function worded(
  review: Review,
  dispute: Dispute,
  schema: LabelSchema,
  readOnly: boolean,
  calls: Calls,
): Worded {
  const { about, said, class_id, name, target, time_ms } = dispute;
  const classes = new Map(schema.classes?.map((c) => [c.id, c]));
  const owner = classes.get(class_id ?? "");
  const relation = schema.relations?.find((r) => r.id === class_id);
  const question = review.versions.question(dispute);
  const attribute = review.versions.attribute(dispute);
  const nameOf = (id: unknown) => review.session.nameOf(String(id));
  const [first] = review.sightOf(dispute).labels;

  const { fps, frame_count } = review.session.state.workspace.item;
  const isWhen = about === "place" && name === "when";

  const title = (): string => {
    switch (about) {
      case "there":
        return "";
      case "class":
        return numberedClasses(schema).has(class_id ?? "") ? "Speaker" : "Class";
      case "attribute":
        return attribute?.name ?? name!;
      case "words":
        return "Words";
      case "place":
        if (isWhen) return fps ? "Time" : "Slices";
        return (name && DETAILS[name]) || (first && PLACES[first.kind]) || "Outline";
      case "relation":
        return relation?.name ?? nameOf(class_id);
      case "order":
        return "Order";
      case "part":
        return time_ms!.map((t) => clock(t, 0)).join("–");
      case "answer":
        return calls.askedAs(key(class_id!, target)) ?? question?.title ?? class_id!;
    }
  };
  const names = new Set(said.map((v) => v.value).filter(Boolean));
  const textOf = (value: unknown): Version => {
    switch (about) {
      case "there": {
        const [yes, no] = readOnly ? ["Marked", "Not marked"] : ["Keep", "Remove"];
        return { text: value === null ? no! : yes! };
      }
      case "class":
      case "part":
        return value === null
          ? { text: "Nothing" }
          : { text: nameOf(value), color: classes.get(String(value))?.color };
      case "relation":
        if (value === null) return { text: "No" };
        return { text: names.size > 1 || value !== class_id ? nameOf(value) : "Yes" };
      case "words":
        return { text: value === null ? "Nothing" : String(value) };
      case "attribute":
      case "answer": {
        const field = attribute ?? question;
        if (value === null || !field) return { text: about === "answer" ? "No answer" : "Nothing" };
        if (field.type !== "preference")
          return { text: inWords({ ...field, title: "" }, value, calls.letterOf, null) || "None" };
        const side = Math.sign(Number(value)); // by how much is not in question
        return { text: side ? `${calls.compared[side < 0 ? 0 : 1]} is better` : "Equally good" };
      }
      default:
        return { text: null };
    }
  };
  /** From when to when each of them has it, as exactly as tells them apart. */
  const spans = (): Version[] => {
    const ends = said.map((voice) => {
      const data = review.versions.versionOf(dispute, voice)[0]?.data;
      const parts = data && isTrack(data) ? partsOf(data, (frame_count ?? 1) - 1) : [];
      const seen = parts.filter((part) => !part.hidden);
      return [seen[0]?.from ?? 0, (seen.at(-1)?.to ?? 0) + 1] as const;
    });
    for (const digits of fps ? [0, 1, 2] : [0]) {
      const at = (frame: number) => clock(msOf(frame, fps!), digits);
      const texts = ends.map(([from, to]) => (fps ? `${at(from)}–${at(to)}` : `${from + 1}–${to}`));
      if (new Set(texts).size === texts.length) return texts.map((text) => ({ text }));
    }
    return ends.map(() => ({ text: null }));
  };
  const { labels } = review.session.state;
  const quoted = first && calls.quote(first);
  const endOf = (label: Label | undefined): Thing | null => {
    const words = label && calls.quote(label);
    const is = classes.get(label?.class_id ?? "");
    return words ? { name: `“${words}”` } : is ? { name: is.name, color: is.color } : null;
  };
  const [from, to] = review.endsOf(dispute).map(endOf);
  const thing = (): Thing | null => {
    if (target) return { name: calls.partOf(target) };
    if (from) return from;
    if (quoted && about !== "place") return { name: `“${quoted}”` };
    if (!owner) return null;
    // It may have another class by now than most people gave it.
    const now = about === "there" ? owner : (classes.get(first?.class_id ?? "") ?? owner);
    return { name: now.name, color: now.color };
  };
  const isOwn = review.state.now.get(dispute.id) === -1;
  const own = isOwn ? textOf(review.versions.value(dispute, labels)) : null;
  return {
    title: title(),
    help: question?.help,
    thing: thing(),
    to: to ?? null,
    versions: isWhen ? spans() : said.map((v) => textOf(v.value)),
    own: own && about === "place" ? { text: null } : own,
  };
}

export function useWorded(review: Review, dispute: Dispute): Worded {
  const schema = useEditor((s) => s.workspace.label_schema);
  const readOnly = useEditor((s) => s.readOnly);
  const labels = useEditor((s) => s.labels);
  const calls = use(CallsContext);
  // biome-ignore lint/correctness/useExhaustiveDependencies: what the labels say is read from the session
  return useMemo(
    () => worded(review, dispute, schema, readOnly, calls),
    [review, dispute, schema, readOnly, calls, labels],
  );
}

const LONG = 120; // letters from which on nobody finds the difference at a glance
const AROUND = 5; // words that stay on each side of it

/** Long texts without the words that all of them begin and end with, except for the nearest ones. */
export function withoutShared(texts: readonly string[]): string[] {
  const all = texts.map((text) => text.match(/\S+\s*/g) ?? []);
  const shortest = Math.min(...all.map((words) => words.length));
  if (all.length < 2 || !texts.some((text) => text.length > LONG)) return [...texts];
  const isShared = (at: number) =>
    all.every((words) => words.at(at)?.trim() === all[0]!.at(at)?.trim());
  let [head, tail] = [0, 0];
  while (head < shortest && isShared(head)) head++;
  while (tail < shortest - head && isShared(-1 - tail)) tail++;
  const [from, to] = [Math.max(0, head - AROUND), Math.max(0, tail - AROUND)];
  return all.map((words) => {
    const text = words
      .slice(from, words.length - to)
      .join("")
      .trim();
    return `${from ? "… " : ""}${text}${to ? " …" : ""}`;
  });
}
