/** What people say about a class as a whole: it is not in the picture, or not every one is marked. */
import { useMemo } from "react";
import { type ClassList, classLists, type Remark } from "@/lib/labels";
import { useEditor, useSession } from "../context";
import type { EditorSession } from "../session";
import { toggled } from "./fields";

export const REMARKS: Record<Remark, { say: string; short: string; tab: string }> = {
  absent: { say: "Not in the picture", short: "not here", tab: "Not here" },
  not_exhaustive: { say: "Not every one is marked", short: "not all", tab: "Not all marked" },
};

const chosenIn = (session: EditorSession, list: ClassList): ReadonlySet<string> =>
  new Set((session.answerTo(list.question.id)?.data.value ?? []) as string[]);

/** Says something about a class, or takes it back. */
function remark(session: EditorSession, list: ClassList, classId: string): void {
  const option = list.optionOf.get(classId);
  if (!option || session.state.readOnly) return;
  const chosen = [...chosenIn(session, list)];
  session.answer(list.question.id, toggled(list.question.options, chosen, option));
}

/** A label of a class shows that it is there after all, whatever somebody said before. */
export function takeBack(
  session: EditorSession,
  list: ClassList,
  classId: string,
  merge: string,
): void {
  const answer = session.answerTo(list.question.id);
  const option = list.optionOf.get(classId);
  const chosen = (answer?.data.value ?? []) as string[];
  if (!answer || !option || !chosen.includes(option)) return;
  const value = chosen.filter((o) => o !== option);
  if (value.length) session.update(answer.id, { data: { ...answer.data, value } }, merge);
  else session.change((draft) => draft.remove(answer.id), merge);
}

export interface Remarks {
  /** What this label schema lets people say. */
  offered: Remark[];
  of(classId: string): Remark | null;
  toggle(classId: string, what: Remark): void;
  /** What fits: not every one is marked where some are, and otherwise there is none. */
  fitting(count: number): Remark | null;
}

export function useRemarks(): Remarks {
  const session = useSession();
  const schema = useEditor((s) => s.workspace.label_schema);
  const labels = useEditor((s) => s.labels);
  const lists = useMemo(() => classLists(schema), [schema]);
  return useMemo(() => {
    const offered = (["absent", "not_exhaustive"] as const).filter((what) => lists[what]);
    const said = new Map<string, Remark>();
    if (offered.length && labels.size)
      for (const what of offered) {
        const list = lists[what]!;
        const chosen = chosenIn(session, list);
        if (!chosen.size) continue;
        for (const [classId, option] of list.optionOf)
          if (chosen.has(option)) said.set(classId, what);
      }
    return {
      offered,
      of: (classId) => said.get(classId) ?? null,
      toggle: (classId, what) => {
        const before = said.get(classId);
        if (before && before !== what) remark(session, lists[before]!, classId);
        remark(session, lists[what]!, classId);
      },
      fitting: (count) => {
        const what = count > 0 ? "not_exhaustive" : "absent";
        return lists[what] ? what : null;
      },
    };
  }, [session, lists, labels]);
}
