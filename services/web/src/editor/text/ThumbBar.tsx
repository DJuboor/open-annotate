/**
 * What the thumb works with in a text on a phone: the classes in one row, and below them what
 * makes sense now. Tap a word, tap its class.
 */
import { Check, CopyCheck, Trash2, X } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { Button, IconButton } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { linkHint } from "../Hint";
import { ClassChips } from "../panels/ClassChips";
import { LinkButton, SameButton } from "../panels/Relations";
import { isSuggestion, type Label } from "../types";
import { labelEverywhere } from "./keys";
import { markingOf, useMarking } from "./marking";

export function ThumbBar({
  onDetails,
  onRight,
  children,
}: {
  /** Opens the sheet, where the attributes of a label are. */
  onDetails: () => void;
  /** Says that the selected suggestions are right and goes to the next one. Without it, none. */
  onRight?: () => void;
  /** What there is to do while nothing is selected: search, the size of the text. */
  children?: ReactNode;
}) {
  const session = useSession();
  const classes = useClasses();
  const cursor = useMarking((s) => s.cursor);
  const texts = useMarking((s) => s.texts);
  const selected = useEditor((s) => s.selected);
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const linking = useEditor((s) => s.linking !== null);
  const linkMode = useEditor((s) => s.linkMode);
  const hasSpans = [...classes.values()].some((c) => c.kinds.includes("span"));
  const chosen = useMemo(
    () => [...selected].flatMap((id) => labels.get(id) ?? []),
    [selected, labels],
  );
  const open = chosen.filter(isSuggestion);
  const one = chosen.length === 1 ? (chosen[0] as Label) : undefined;
  const words =
    cursor && texts.get(cursor.part)?.passage.slice(cursor).replace(/\s+/g, " ").slice(0, 80);

  let now: ReactNode = null;
  if (linkMode) {
    now = (
      <>
        <span className="flex-1 px-1.5 text-ink-2 leading-snug">
          {linkHint(linkMode, linking, "Tap")}
        </span>
        {linkMode === "same" && linking && (
          <Button size="sm" variant="ghost" onClick={() => session.startSame()}>
            Next one
          </Button>
        )}
        <Button size="sm" onClick={() => session.stopLink()}>
          Done
        </Button>
      </>
    );
  } else if (chosen.length && !readOnly) {
    now = (
      <>
        <IconButton icon={X} label="Select nothing" size="md" onClick={() => session.select([])} />
        {open.length > 0 && (
          <Button
            size="sm"
            icon={Check}
            onClick={
              onRight ??
              (() => {
                session.confirm(open.map((l) => l.id));
                session.select([]);
              })
            }
          >
            Right
          </Button>
        )}
        <span className="flex-1" />
        {one && !!classes.get(one.class_id)?.attributes?.length && (
          <Button size="sm" onClick={onDetails}>
            Details
          </Button>
        )}
        <SameButton size="md" />
        <LinkButton size="md" />
        {one && (
          <IconButton
            icon={CopyCheck}
            label="Label the same words everywhere"
            size="md"
            onClick={() => labelEverywhere(session, one)}
          />
        )}
        <IconButton
          icon={Trash2}
          label="Delete"
          size="md"
          onClick={() => session.remove(chosen.map((l) => l.id))}
        />
      </>
    );
  } else if (cursor && !readOnly) {
    now = (
      <>
        <IconButton
          icon={X}
          label="Select nothing"
          size="md"
          onClick={() => markingOf(session).setState({ cursor: null })}
        />
        <span className="line-clamp-2 min-w-0 flex-1 px-1 leading-snug">
          <span className="font-[580]">{words}</span>
        </span>
      </>
    );
  }
  return (
    <div className="shrink-0 pb-1">
      {hasSpans && <ClassChips />}
      <div className="flex h-13 items-center gap-0.5 px-2">
        {now ?? (
          <>
            {hasSpans && !readOnly && (
              <span className="min-w-0 flex-1 text-pretty px-1.5 text-caption text-ink-2 [&:has(~search)]:hidden">
                Tap or hold a word
              </span>
            )}
            {!readOnly && labels.size > 1 && (
              <>
                <SameButton size="md" />
                <LinkButton size="md" />
              </>
            )}
            {children}
          </>
        )}
      </div>
    </div>
  );
}
