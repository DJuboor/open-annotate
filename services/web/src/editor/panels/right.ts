/** Saying that what a model suggested is right, for the editors where labels have a place. */
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import { isSuggestion, type Label } from "../types";

const isOpen = (label: Label | undefined): label is Label =>
  !!label && isSuggestion(label) && label.kind !== "answer" && label.kind !== "relation";

/**
 * Says that the selected suggestions are right and goes to the next one that is left, with Enter as
 * well. Undefined while no suggestion is selected.
 */
export function useRight(
  /** Brings a label into view. */
  show: (label: Label) => void,
): (() => void) | undefined {
  const session = useSession();
  const isSuggested = useEditor(
    (s) => !s.readOnly && [...s.selected].some((id) => isOpen(s.labels.get(id))),
  );
  const run = () => {
    session.confirm(session.state.selected);
    const { labels, selected, hidden } = session.state;
    const all = [...labels.values()];
    const at = all.findLastIndex((l) => selected.has(l.id));
    const next = [...all.slice(at + 1), ...all.slice(0, at + 1)].find(
      (l) => isOpen(l) && !hidden.has(l.id) && !hidden.has(l.class_id),
    );
    session.select(next ? [next.id] : []);
    if (next) show(next);
  };
  useShortcuts([
    {
      keys: "enter",
      label: "Say that the suggestion is right, and go to the next one",
      group: "Suggestions",
      when: () => isSuggested && !session.state.oneByOne,
      run,
    },
  ]);
  return isSuggested ? run : undefined;
}
