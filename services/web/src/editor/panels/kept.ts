/**
 * Which digit chooses which class, where there are more classes than digits and no groups. The
 * classes that somebody used keep their digits in every task of the project, in this browser.
 */

import { use, useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { EditorActionsProvider } from "../actions";
import { useEditor, useSession } from "../context";
import { isSuggestion } from "../types";

/** The classes that were used, their places among the digits if they have one, and how often. */
export type Kept = readonly (readonly [classId: string, place: number | null, uses: number])[];

/** How many more uses a class needs to take a digit. The first few say little about what is rare. */
const FAR_MORE = 10;

/**
 * What is kept after a class was used. One without a digit takes the first that nothing used has.
 * People know by heart what a digit does, so once all of them are taken, a class gets the digit of
 * another only when it was used far more, which is also more than twice as often.
 *
 * @param shown The classes at the digits now, which includes some that nobody has used.
 */
export function keep(kept: Kept, id: string, shown: readonly (string | undefined)[]): Kept {
  const [, own = null, before = 0] = kept.find(([known]) => known === id) ?? [];
  const others = kept.filter(([known]) => known !== id);
  const uses = before + 1;
  if (own !== null) return [...others, [id, own, uses]];
  const holders = others.filter(([, at]) => at !== null);
  const taken = new Set(holders.map(([, at]) => at));
  const here = shown.indexOf(id);
  const free = here >= 0 ? here : shown.findIndex((_, i) => !taken.has(i));
  if (free >= 0) return [...others, [id, free, uses]];
  const rarest = holders.reduce((a, b) => (b[2] < a[2] ? b : a));
  if (uses <= rarest[2] + Math.max(rarest[2], FAR_MORE)) return [...others, [id, null, uses]];
  const rest = others.map((k) => (k === rarest ? ([k[0], null, k[2]] as const) : k));
  return [...rest, [id, rarest[1], uses]];
}

const NOTHING: Kept = [];
const place = (projectId: string) => `oa-class-digits-${projectId}`;
const read = (projectId: string): Kept =>
  JSON.parse(localStorage.getItem(place(projectId)) ?? "null") ?? NOTHING;
const useAll = create<Record<string, Kept>>()(() => ({}));

export function useKept(): Kept {
  const id = useEditor((s) => s.workspace.project.id);
  const trial = use(EditorActionsProvider)?.trial;
  const kept = useAll((s) => s[id]);
  return useMemo(() => kept ?? (trial ? NOTHING : read(id)), [kept, trial, id]);
}

/**
 * Keeps the digits of the classes that get labels while somebody works.
 *
 * @param shown The classes at the digits, or null where digits do not change.
 */
export function useKeeping(shown: readonly (string | undefined)[] | null): void {
  const session = useSession();
  const trial = use(EditorActionsProvider)?.trial;
  const latest = useRef(shown);
  latest.current = shown;
  useEffect(() => {
    if (trial) return;
    const { id } = session.state.workspace.project;
    return session.store.subscribe(({ labels }, { labels: before }) => {
      if (!latest.current || labels === before) return;
      for (const label of labels.values()) {
        if (isSuggestion(label) || before.get(label.id)?.class_id === label.class_id) continue;
        const known = new Set(session.state.workspace.label_schema.classes?.map((c) => c.id));
        if (!known.has(label.class_id)) continue;
        // Read again, because another tab may have used something in the meantime.
        const left = read(id).filter(([other]) => known.has(other));
        const next = keep(left, label.class_id, latest.current);
        localStorage.setItem(place(id), JSON.stringify(next));
        useAll.setState({ [id]: next });
      }
    });
  }, [session, trial]);
}
