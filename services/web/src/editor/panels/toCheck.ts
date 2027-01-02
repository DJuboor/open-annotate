/** What models suggested and nobody has checked yet, and how to take or remove all of it. */
import { useMemo } from "react";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import { say } from "../say";
import { isSuggestion } from "../types";

interface ToCheck {
  count: number;
  /** Whether some of it is marked in the work, and not only answered. */
  hasPlaces: boolean;
  confirmAll: () => void;
  removeAll: () => void;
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
              isSuggestion(l) &&
              !(l.kind === "answer" && (isReview || l.class_id === rubric)) &&
              !(l.kind === "relation" && ordering.has(l.class_id)),
          ),
    [labels, isReview, rubric, ordering, readOnly],
  );
  const ids = open.map((l) => l.id);
  return {
    count: ids.length,
    hasPlaces: open.some((l) => l.kind !== "answer" && l.kind !== "relation"),
    confirmAll: () => {
      const order = [...labels.values()].filter(
        (l) => l.kind === "relation" && ordering.has(l.class_id),
      );
      session.confirm([...ids, ...order.map((l) => l.id)]);
      say(session, `Kept ${plural(ids.length, "suggestion")} as right`, { undo: true });
    },
    removeAll: () => {
      session.remove(ids);
      say(session, `Removed ${plural(ids.length, "suggestion")}`, { undo: true });
    },
  };
}

/** Their keys. Once in every editor, wherever the buttons are. */
export function useToCheckKeys({ hasPlaces, confirmAll, removeAll }: ToCheck): void {
  useShortcuts(
    [
      {
        keys: "shift+enter",
        label: "All suggestions are right",
        group: "Editing",
        run: confirmAll,
      },
      {
        keys: "shift+backspace",
        label: "Remove all suggestions",
        group: "Editing",
        run: removeAll,
      },
    ],
    hasPlaces,
  );
}
