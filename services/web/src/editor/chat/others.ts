/** For reviewers: what other people and models answered, and where they do not agree. */
import type { Schemas } from "@/api/client";
import { comparedInWords } from "@/lib/labels";
import { useEditor } from "../context";
import { type Answers, askedTargets } from "../required";
import type { Labels, Question, Workspace } from "../types";
import type { Asked, Part } from "./content";
import { answersOf, type Flag, flagOf, noteOf } from "./flow";

export interface Said {
  /** The id is that of their set of labels. */
  who: { id: string; name: string; isModel: boolean };
  value: unknown;
  note?: string | null;
}
export type Others = ReadonlyMap<string, Said[]>;

const known = new WeakMap<Workspace, Others>();

/** Answers of everybody else by question and target. */
export function useOthers(): Others {
  const workspace = useEditor((s) => s.workspace);
  const found = known.get(workspace) ?? othersOf(workspace);
  known.set(workspace, found);
  return found;
}

function othersOf({ others: sets, work, item, label_schema }: Workspace): Others {
  const found = new Map<string, Said[]>();
  // Somebody who only looks sees the one set already, as the answers themselves.
  if (!work && sets.length === 1) return found;
  sets.forEach((set, i) => {
    const labels = new Map(set.annotations.map((a) => [a.id, a])) as unknown as Labels;
    const answers = answersOf(labels);
    // What they said before they found an earlier mistake does not count anymore.
    const ended = label_schema.questions?.filter((q) => q.stop_after?.length) ?? [];
    const asked = ended.map(
      (q) => [`${q.id}@`, new Set(askedTargets(q, item.content, answers))] as const,
    );
    const who = {
      id: set.assignment_id,
      name: nameOf(set, i),
      isModel: !set.user && !!set.origin,
    };
    for (const [key, { value, note, target }] of answers) {
      if (asked.some(([id, left]) => key.startsWith(id) && !left.has(target ?? undefined)))
        continue;
      found.set(key, [...(found.get(key) ?? []), { who, value, note }]);
    }
  });
  return found;
}

const nameOf = (set: Schemas["LabelSet"], index: number): string =>
  set.user?.name ?? set.origin ?? `Person ${index + 1}`;

/** Equal answers give equal text. */
const sameAs = (value: unknown): string =>
  JSON.stringify(typeof value === "string" ? value.trim() : value);

/** The questions that people answered differently. Written text always differs, so it does not count. */
export function disputed(others: Others, asked: Asked[]): ReadonlySet<string> {
  return new Set(
    asked
      .filter(
        ({ key, question }) =>
          question.type !== "text" &&
          new Set(
            others
              .get(key)
              ?.filter((s) => !s.who.isModel)
              .map((s) => sameAs(s.value)),
          ).size > 1,
      )
      .map(({ key }) => key),
  );
}

/** Whether an answer can be pressed, so that it shows itself who chose it. */
export const isPressed = ({ type, options }: Question): boolean =>
  ["boolean", "rating", "preference"].includes(type) ||
  (["select", "multiselect"].includes(type) && (options?.length ?? 0) <= MOST);
/** More options than this are found by typing. */
const MOST = 20;

/** Those who chose an option, or gave exactly this answer. */
export const whoSaid = (said: Said[] | undefined, value: unknown): Said[] =>
  said?.filter((s) => [s.value].flat().includes(value)) ?? [];

/** Answers with the people who gave them, the most frequent one first. */
export function byAnswer(said: Said[]): { value: unknown; said: Said[] }[] {
  const groups = new Map<string, Said[]>();
  for (const one of said) {
    const key = sameAs(one.value);
    groups.set(key, [...(groups.get(key) ?? []), one]);
  }
  return [...groups.values()]
    .map((said) => ({ value: said[0]!.value, said }))
    .sort((a, b) => b.said.length - a.said.length);
}

/** An answer in words. letterOf gives the letter of a response, first and second those compared. */
export function inWords(
  question: Question,
  value: unknown,
  letterOf: (response: string) => string,
  compared: [string, string] | null,
): string {
  const nameOf = (id: unknown) => question.options?.find((o) => o.id === id)?.name ?? String(id);
  switch (question.type) {
    case "boolean":
      return value ? "Yes" : "No";
    case "select":
      return nameOf(value);
    case "multiselect":
      return (value as string[]).map(nameOf).join(", ");
    case "ranking":
      return (value as string[][])
        .map((group) => group.map(letterOf).sort().join(" and "))
        .join(", then ");
    case "preference":
      return compared ? comparedInWords(question, value as number, compared) : String(value);
    default:
      return String(value);
  }
}

/** What was answered about a part that makes it worth another look, in words. */
export function found(part: Part, answers: Answers): string[] {
  const words = (flag: Flag | null) =>
    flag ? [inWords(flag.asked.question, flag.value, String, null).replace(/^-/, "−")] : [];
  const notes = part.questions
    .filter((a) => a.question.type === "multiselect")
    .flatMap((a) => words(noteOf({ ...part, questions: [a] }, answers)));
  return [...words(flagOf(part, answers)), ...notes];
}
