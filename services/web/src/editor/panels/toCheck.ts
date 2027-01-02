/** What nobody has checked yet: suggestions, and in a review what one person marked. */
import { useMemo } from "react";
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import { hasClass } from "../required";
import { say } from "../say";
import { isSuggestion } from "../types";

interface ToCheck {
  count: number;
  /** Whether some of it is marked in the work, and not only answered. */
  hasPlaces: boolean;
  confirmAll: () => void;
  /** Not of what a person marked: that is sent back to them instead. */
  removeAll?: () => void;
}

/** The relations that only say how things follow each other, which shows at the things. */
function useOrdering(): ReadonlySet<string> {
  const { relations } = useEditor((s) => s.workspace.label_schema);
  return useMemo(
    () => new Set(relations?.filter((r) => r.means !== "link").map((r) => r.id)),
    [relations],
  );
}

export function useToCheck(): ToCheck {
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const unchecked = useEditor((s) => s.unchecked);
  const ordering = useOrdering();
  const isReview = session.stage === "review";
  const rubric = useEditor(
    (s) => s.workspace.label_schema.questions?.find((q) => q.type === "rubric")?.id,
  );
  const open = useMemo(
    () =>
      readOnly
        ? []
        : [...labels.values()].filter(
            // A reviewer looks at every answer anyway, and the criteria of a rubric are taken one
            // by one.
            (l) =>
              (isSuggestion(l) || unchecked?.has(l.id)) &&
              !(l.kind === "answer" && (isReview || l.class_id === rubric)) &&
              !(l.kind === "relation" && ordering.has(l.class_id)),
          ),
    [labels, unchecked, isReview, rubric, ordering, readOnly],
  );
  const ids = open.map((l) => l.id);
  return {
    count: ids.length,
    hasPlaces: open.some(hasClass),
    confirmAll: () => {
      const order = [...labels.values()].filter(
        (l) => l.kind === "relation" && ordering.has(l.class_id),
      );
      session.confirm([...ids, ...order.map((l) => l.id)]);
      if (!unchecked) say(session, `Kept ${ids.length}`, { undo: true });
    },
    removeAll: unchecked
      ? undefined
      : () => {
          session.remove(ids);
          say(session, `Removed ${ids.length}`, { undo: true });
        },
  };
}

/** Their keys. Once in every editor, wherever the buttons are. */
export function useToCheckKeys({ hasPlaces, confirmAll, removeAll }: ToCheck): void {
  useShortcuts(
    [
      {
        keys: "shift+enter",
        label: "Keep all",
        group: "Editing",
        run: confirmAll,
      },
      ...(removeAll
        ? [{ keys: "shift+backspace", label: "Remove all", group: "Editing", run: removeAll }]
        : []),
    ],
    hasPlaces,
  );
}
