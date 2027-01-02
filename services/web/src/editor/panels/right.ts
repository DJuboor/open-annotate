/**
 * Saying that labels are right, one after the other, for the editors where labels have a place:
 * what a model suggested, and in a review what one person marked.
 */
import { useEffect, useRef } from "react";
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import { hasClass } from "../required";
import type { Label, Labels } from "../types";

/**
 * Goes through what is to check. onRight says that the selected labels are right and goes to the
 * next one that is left: undefined while no such label is selected. onCheck goes to the first one,
 * and is undefined when none is left. Enter does both. Deleting one, however somebody does it, goes
 * to the next one too.
 */
export function useRight(
  /** Brings a label into view, and with null everything again, because none is left. */
  show: (label: Label | null) => void,
  /** Whether Enter has another meaning now. Without it, as long as a tool for drawing is chosen. */
  isDrawing?: () => boolean,
  /** In which order people go through labels. Without it, as they were made. */
  inOrder: (labels: Labels) => Iterable<Label> = (labels) => labels.values(),
): { onRight?: () => void; onCheck?: () => void } {
  const session = useSession();
  const isOpen = (label: Label | undefined): label is Label =>
    !!label && hasClass(label) && session.isToCheck(label);
  const isChosen = useEditor(
    (s) => !s.readOnly && [...s.selected].some((id) => isOpen(s.labels.get(id))),
  );
  const isLeft = useEditor((s) => !s.readOnly && [...s.labels.values()].some(isOpen));
  /** Goes to the next one behind some labels, as they were in this order. */
  const goOn = (before: Labels, behind: ReadonlySet<string>) => {
    const { labels, hidden } = session.state;
    const all = [...inOrder(before)].map((label) => label.id);
    const at = all.findLastIndex((id) => behind.has(id));
    const next = [...all.slice(at + 1), ...all.slice(0, at + 1)]
      .map((id) => labels.get(id))
      .find((l) => isOpen(l) && !hidden.has(l.id) && !hidden.has(l.class_id));
    session.select(next ? [next.id] : []);
    show(next ?? null);
  };
  const run = () => {
    session.confirm(session.state.selected);
    goOn(session.state.labels, session.state.selected);
  };
  const latest = useRef({ goOn, isOpen });
  latest.current = { goOn, isOpen };
  useEffect(
    () =>
      session.store.subscribe(({ labels, selected, oneByOne }, before) => {
        if (labels === before.labels || selected.size || !before.selected.size) return;
        if (session.replaying || oneByOne) return;
        const { goOn, isOpen } = latest.current;
        const removed = [...before.selected].every(
          (id) => !labels.has(id) && isOpen(before.labels.get(id)),
        );
        if (removed) goOn(before.labels, before.selected);
      }),
    [session],
  );
  /** Whether Enter goes to the first one. */
  const waits = () => {
    const { labels, selected, drawing, readOnly } = session.state;
    if (readOnly || selected.size || (isDrawing?.() ?? drawing)) return false;
    return [...labels.values()].some(isOpen);
  };
  useShortcuts([
    {
      keys: "enter",
      label: "Keep it, and go to the next one",
      group: "Suggestions",
      when: () => (isChosen || waits()) && !session.state.oneByOne,
      run,
    },
  ]);
  return {
    onRight: isChosen ? run : undefined,
    onCheck: isLeft ? () => goOn(session.state.labels, new Set()) : undefined,
  };
}
