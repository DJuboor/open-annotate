/** Saying that what a model suggested is right, for the editors where labels have a place. */
import { useEffect, useRef } from "react";
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import { isSuggestion, type Label, type Labels } from "../types";

const isOpen = (label: Label | undefined): label is Label =>
  !!label && isSuggestion(label) && label.kind !== "answer" && label.kind !== "relation";

/**
 * Goes through suggestions. onRight says that the selected ones are right and goes to the next one
 * that is left: undefined while no suggestion is selected. onCheck goes to the first one, and is
 * undefined when none is left. Enter does both. Deleting a suggestion, however somebody does it,
 * goes to the next one too.
 */
export function useRight(
  /** Brings a label into view. */
  show: (label: Label) => void,
  /** Whether Enter has another meaning now. Without it, as long as a tool for drawing is chosen. */
  isDrawing?: () => boolean,
  /** In which order people go through labels. Without it, as they were made. */
  inOrder: (labels: Labels) => Iterable<Label> = (labels) => labels.values(),
): { onRight?: () => void; onCheck?: () => void } {
  const session = useSession();
  const isSuggested = useEditor(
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
    if (next) show(next);
  };
  const run = () => {
    session.confirm(session.state.selected);
    goOn(session.state.labels, session.state.selected);
  };
  const latest = useRef(goOn);
  latest.current = goOn;
  useEffect(
    () =>
      session.store.subscribe(({ labels, selected, oneByOne }, before) => {
        if (labels === before.labels || selected.size || !before.selected.size) return;
        if (session.replaying || oneByOne) return;
        const removed = [...before.selected].every(
          (id) => !labels.has(id) && isOpen(before.labels.get(id)),
        );
        if (removed) latest.current(before.labels, before.selected);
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
      label: "Say that the suggestion is right, and go to the next one",
      group: "Suggestions",
      when: () => (isSuggested || waits()) && !session.state.oneByOne,
      run,
    },
  ]);
  return {
    onRight: isSuggested ? run : undefined,
    onCheck: isLeft ? () => goOn(session.state.labels, new Set()) : undefined,
  };
}
