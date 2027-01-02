/**
 * What all texts of an open task share: where the word cursor is, and what is searched. A chat
 * shows many texts, and the keyboard belongs to one of them at a time.
 */
import { create, useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { useSession } from "../context";
import type { EditorSession } from "../session";
import type { Label, ObjectClass } from "../types";
import type { Passage, Range } from "./passage";

/** The part of a chat a text is, such as "messages/2"; empty when the text is the whole item. */
export type Part = string;
export type Span = Extract<Label, { kind: "span" }>;

export interface MountedText {
  element: HTMLElement;
  passage: Passage;
  /** Scrolls a place into view, or with `isLed` to where somebody can read what is around it. */
  reveal: (unit: number, isLed?: boolean) => void;
}

interface Marking {
  texts: ReadonlyMap<Part, MountedText>;
  /** Words that are about to become a label. */
  cursor: ({ part: Part } & Range) | null;
  find: { query: string; index: number } | null;
  /** What chose the words last. Keys need neither handles nor the classes next to them. */
  near: "mouse" | "touch" | null;
}

const start = () =>
  createStore<Marking>()(() => ({
    texts: new Map(),
    cursor: null,
    find: null,
    near: null,
  }));
const markings = new WeakMap<EditorSession, ReturnType<typeof start>>();

export function markingOf(session: EditorSession) {
  let marking = markings.get(session);
  if (!marking) {
    marking = start();
    markings.set(session, marking);
  }
  return marking;
}

export function useMarking<T>(select: (state: Marking) => T): T {
  return useStore(markingOf(useSession()), select);
}

/** The mounted texts in the order of the page. */
export function inOrder(texts: Marking["texts"]): [Part, MountedText][] {
  return [...texts].sort(([, a], [, b]) =>
    a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
  );
}

/** Puts the cursor on words. Selected labels are let go, so a class is meant for the words. */
export function setCursor(
  session: EditorSession,
  cursor: Marking["cursor"],
  near: Marking["near"] = null,
): void {
  const { linkMode, selected } = session.state;
  if (cursor && selected.size && !linkMode) session.select([]);
  markingOf(session).setState({ cursor, near });
}

export const partOf = (span: Span): Part => span.data.target ?? "";

/** Leads to the words of a label. */
export function reveal(session: EditorSession, label: Label): void {
  if (label.kind !== "span") return;
  const text = markingOf(session).getState().texts.get(partOf(label));
  text?.reveal(text.passage.unitsOf(label.data).start, true);
}

/** The class that words get now, if it is one for words. */
export function activeClass(session: EditorSession): ObjectClass | undefined {
  const { workspace, activeClass } = session.state;
  const found = workspace.label_schema.classes?.find((c) => c.id === activeClass);
  return found?.kinds.includes("span") ? found : undefined;
}

/**
 * Labels words and selects the label, or the one that was there already. Returns whether it could,
 * which takes a class that somebody chose.
 */
export function mark(session: EditorSession, part: Part, passage: Passage, range: Range): boolean {
  const owner = activeClass(session);
  if (!owner || session.state.readOnly) return false;
  let id: string | undefined;
  for (const label of session.state.labels.values()) {
    if (label.kind !== "span" || label.class_id !== owner.id || partOf(label) !== part) continue;
    const { start, end } = passage.unitsOf(label.data);
    if (start === range.start && end === range.end) id = label.id;
  }
  id ??= session.add({
    class_id: owner.id,
    kind: "span",
    data: { ...passage.pointsOf(range), ...(part && { target: part }) },
    attributes: Object.fromEntries(
      (owner.attributes ?? []).flatMap((a) => (a.default != null ? [[a.id, a.default]] : [])),
    ),
  });
  markingOf(session).setState({ cursor: null });
  session.select([id]);
  return true;
}

/** Labels another mention of the thing that is being joined, with its class. */
export function markMention(
  session: EditorSession,
  part: Part,
  passage: Passage,
  range: Range,
): void {
  const { linking, labels } = session.state;
  const first = linking && labels.get(linking);
  if (first) session.store.setState({ activeClass: first.class_id });
  mark(session, part, passage, range);
}

// --- Size of the text ------------------------------------------------------------------------

const SIZES = [13, 15, 17, 20, 24];
const KEY = "oa-text-size";

/** How large people want to read, in pixels. Remembered in this browser. */
export const useTextSize = create<{ size: number; change: (step: 1 | -1) => void }>()(
  (set, get) => ({
    size: SIZES.find((s) => s === Number(localStorage.getItem(KEY))) ?? 17,
    change: (step) => {
      const size = SIZES[SIZES.indexOf(get().size) + step];
      if (!size) return;
      localStorage.setItem(KEY, String(size));
      set({ size });
    },
  }),
);
export const canChangeSize = (size: number, step: 1 | -1): boolean =>
  SIZES[SIZES.indexOf(size) + step] !== undefined;
