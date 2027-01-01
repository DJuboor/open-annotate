/** Classes, wordings and limits while somebody tries them. They stay in this browser until they are kept. */
import { useState } from "react";
import type { Schemas } from "@/api/client";
import type { Project } from "@/shell/project";
import { nextColors } from "../../../schemas/colors";
import { idFor } from "../../../schemas/edits";

export const MOST = 5;

export interface Wording {
  text: string;
  color: string;
}
export interface Wanted {
  id: string;
  name: string;
  color: string;
  /** Never empty: the name of the class is the first wording until somebody takes it out. */
  words: Wording[];
  /** Typed here, and not in the label schema yet. */
  isNew: boolean;
}

interface Draft {
  classes: Wanted[];
  /** What somebody set here, by the id of the model and of the class. */
  limits: Record<string, Record<string, number>>;
}

const KEY = "oa-words-";
const AREAS = ["bbox", "polygon", "mask"];
const NAMES = ["span"];

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The classes of a label schema that models find, with their wordings in colors. */
function fromSchema(project: Project): Wanted[] {
  const kinds = project.modality === "image" ? AREAS : NAMES;
  const classes = (project.label_schema.classes ?? []).filter((c) =>
    c.kinds.some((kind) => kinds.includes(kind)),
  );
  const used = classes.map((c) => c.color ?? "");
  return classes.map((c) => {
    const words = c.words?.length ? c.words : [c.name];
    const more = nextColors(used, words.length - 1);
    used.push(...more);
    const colors = [c.color ?? nextColors(used, 1)[0]!, ...more];
    return {
      ...{ id: c.id, name: c.name, color: colors[0]!, isNew: false },
      words: words.map((text, n) => ({ text, color: colors[n]! })),
    };
  });
}

/** What somebody left here, for the classes that are still there. */
function restored(project: Project): Draft {
  const now = fromSchema(project);
  let left: Draft | null = null;
  try {
    left = JSON.parse(localStorage.getItem(KEY + project.id) ?? "null");
  } catch {
    // Somebody else wrote there. Then it begins with what is kept.
  }
  const known = new Map(left?.classes.map((c) => [c.id, c]));
  const classes = now.map((c) => ({ ...c, words: known.get(c.id)?.words ?? c.words }));
  const ids = new Set(now.map((c) => c.id));
  const added = left?.classes.filter((c) => c.isNew && !ids.has(c.id)) ?? [];
  return { classes: [...classes, ...added], limits: left?.limits ?? {} };
}

export type Change = ReturnType<typeof useWordings>;

export function useWordings(project: Project) {
  const [draft, setDraft] = useState(() => restored(project));
  const change = (next: Draft): void => {
    localStorage.setItem(KEY + project.id, JSON.stringify(next));
    setDraft(next);
  };
  const edit = (id: string, to: (c: Wanted) => Wanted): void =>
    change({ ...draft, classes: draft.classes.map((c) => (c.id === id ? to(c) : c)) });
  const colors = (): string[] =>
    draft.classes.flatMap((c) => [c.color, ...c.words.map((w) => w.color)]);
  return {
    classes: draft.classes,
    limits: draft.limits,
    /** Says what is wrong with a wording, or adds it. */
    add(id: string, typed: string): string | null {
      const text = typed.trim();
      if (!text) return null;
      const other = draft.classes.find((c) => c.words.some((w) => same(w.text, text)));
      if (other) return other.id === id ? "It is there already" : `“${other.name}” has it already`;
      const [color] = nextColors(colors(), 1);
      edit(id, (c) => ({ ...c, words: [...c.words, { text, color: color! }] }));
      return null;
    },
    remove: (id: string, text: string): void =>
      edit(id, (c) => ({ ...c, words: c.words.filter((w) => w.text !== text) })),
    addClass(typed: string): string | null {
      const name = typed.trim();
      if (!name) return null;
      if (draft.classes.some((c) => same(c.name, name) || c.words.some((w) => same(w.text, name))))
        return "It is there already";
      const { classes = [], questions = [], relations = [] } = project.label_schema;
      const taken = [...classes, ...questions, ...relations, ...draft.classes].map((c) => c.id);
      const id = idFor(name, new Set(taken));
      const [color] = nextColors(colors(), 1);
      const words = [{ text: name, color: color! }];
      change({
        ...draft,
        classes: [...draft.classes, { id, name, color: color!, words, isNew: true }],
      });
      return null;
    },
    removeClass: (id: string): void =>
      change({ ...draft, classes: draft.classes.filter((c) => c.id !== id) }),
    setLimit(model: string, id: string, limit: number | null): void {
      const { [id]: _, ...others } = draft.limits[model] ?? {};
      const mine = limit === null ? others : { ...others, [id]: limit };
      change({ ...draft, limits: { ...draft.limits, [model]: mine } });
    },
    /** What is kept on the server now needs no copy here. */
    forget(): void {
      localStorage.removeItem(KEY + project.id);
      setDraft({
        limits: {},
        classes: draft.classes.map((c) => ({ ...c, isNew: false })),
      });
    },
  };
}

/** The wordings as the label schema has them: none when it is just the name. */
const kept = (c: Wanted): string[] => {
  const words = c.words.map((w) => w.text);
  return words.length === 1 && words[0] === c.name ? [] : words;
};

/** The classes that are different from those in the label schema, as the server takes them. */
export function changed(project: Project, classes: Wanted[]): Schemas["ClassWordsIn"][] {
  const before = new Map(project.label_schema.classes?.map((c) => [c.id, c.words ?? []]));
  return classes
    .filter((c) => c.isNew || kept(c).join("\n") !== before.get(c.id)?.join("\n"))
    .map((c) => ({ class_id: c.id, name: c.isNew ? c.name : null, words: kept(c) }));
}
