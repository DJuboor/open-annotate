import { createContext, type ReactNode, use, useCallback, useMemo } from "react";
import { useStore } from "zustand";
import type { Schemas } from "@/api/client";
import { wordsField } from "@/lib/labels";
import { missing, outdated } from "./required";
import type { EditorSession, EditorState } from "./session";
import { inList } from "./table/html";
import { contentOf } from "./turns";
import type { Label, LabelProblem, Labels, ObjectClass } from "./types";

type LabelSet = Schemas["LabelSet"];

const SessionContext = createContext<EditorSession | null>(null);

export function SessionProvider({
  session,
  children,
}: {
  session: EditorSession;
  children: ReactNode;
}) {
  return <SessionContext value={session}>{children}</SessionContext>;
}

/** The session of the open task, for changing things. */
export function useSession(): EditorSession {
  const session = use(SessionContext);
  if (!session) throw new Error("useSession works only inside an editor");
  return session;
}

/** Part of the editor's state: `const labels = useEditor((s) => s.labels)`. */
export function useEditor<T>(select: (state: EditorState) => T): T {
  return useStore(useSession().store, select);
}

/**
 * Whose labels are shown while nobody has decided what the right ones are, or null. Only when
 * somebody looks at a task: a reviewer starts from labels and changes them.
 */
export function useUndecided(): LabelSet | null {
  const { shown, others } = useEditor((s) => s.workspace);
  const chosen = useSession().shown;
  const people = others.filter((s) => s.stage === "annotate" && s.state === "submitted");
  if (chosen || !shown || people.length < 2) return null;
  return others.find((s) => s.assignment_id === shown) ?? null;
}

/** The object classes of the label schema, by id. */
export function useClasses(): ReadonlyMap<string, ObjectClass> {
  const classes = useEditor((s) => s.workspace.label_schema.classes);
  return useMemo(() => new Map(classes?.map((c) => [c.id, c])), [classes]);
}

/** What somebody wrote about a label, such as the words of a line on a receipt, or nothing. */
export function useWritten(): (label: Label) => string {
  const classes = useClasses();
  return useCallback(
    ({ class_id, attributes }) => {
      const field = wordsField(classes.get(class_id)?.attributes);
      const words = field && attributes[field.id];
      return typeof words === "string" ? inList(words) : "";
    },
    [classes],
  );
}

/** Labels counted by class in the order they were made, so "Car 3" stays Car 3. */
export function numbersOf(labels: Labels): ReadonlyMap<string, number> {
  const seen = new Map<string, number>();
  const numbers = new Map<string, number>();
  for (const { id, kind, class_id } of labels.values()) {
    if (kind === "answer" || kind === "relation") continue;
    const number = (seen.get(class_id) ?? 0) + 1;
    seen.set(class_id, number);
    numbers.set(id, number);
  }
  return numbers;
}

export function useNumbers(): ReadonlyMap<string, number> {
  const labels = useEditor((s) => s.labels);
  return useMemo(() => numbersOf(labels), [labels]);
}

/** Everything that is left to do before submitting, whether or not somebody tried already. */
export function useMissing(): LabelProblem[] {
  const schema = useEditor((s) => s.workspace.label_schema);
  const item = useEditor((s) => s.workspace.item);
  const turns = useEditor((s) => s.workspace.turns);
  const labels = useEditor((s) => s.labels);
  return useMemo(
    () => missing(schema, contentOf({ item, turns }), labels),
    [schema, item, turns, labels],
  );
}

/** Labels that the label schema has no place for any more. */
export function useOutdated(): LabelProblem[] {
  const schema = useEditor((s) => s.workspace.label_schema);
  const labels = useEditor((s) => s.labels);
  return useMemo(() => outdated(schema, labels.values()), [schema, labels]);
}

/** Labels that still need a relation to another one, and which. */
export function useUnlinked(): ReadonlyMap<string, string> {
  const relations = useEditor((s) => s.workspace.label_schema.relations);
  const left = useMissing();
  return useMemo(() => {
    const names = new Map(relations?.flatMap((r) => (r.required ? [[r.id, r.name]] : [])));
    return new Map(
      left.flatMap(({ annotation_id: id, field }) =>
        id && names.has(field) ? [[id, names.get(field)!] as const] : [],
      ),
    );
  }, [relations, left]);
}

/**
 * What to mark as wrong: labels that were refused or whose class is gone, and what is missing once
 * somebody tried to submit.
 */
export function useProblems(): LabelProblem[] {
  const refused = useEditor((s) => s.problems);
  const attempted = useEditor((s) => s.attempted);
  const left = useMissing();
  const old = useOutdated();
  return useMemo(() => [...refused, ...(attempted ? left : old)], [refused, attempted, left, old]);
}
