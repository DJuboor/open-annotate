/** Labels on the words of a text, links between them, and questions about it. */
import { AArrowDown, AArrowUp } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton } from "@/ui";
import { useEditor, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { Hint, linkHint } from "../Hint";
import { Classes, Compare, Inspector, ItemQuestions, LabelList, Relations } from "../panels";
import { Suggestions } from "../panels/Suggestions";
import { useReadingKeys } from "../reading";
import type { Label } from "../types";
import { Find } from "./Find";
import { canChangeSize, useTextSize } from "./marking";
import { type Passage, passageOf } from "./passage";
import { SpanText } from "./SpanText";
import { ThumbBar } from "./ThumbBar";

export default function TextEditor() {
  const content = useEditor((s) => s.workspace.item.content);
  const passage = useMemo(() => passageOf(content), [content]);
  const { text } = passage;
  const hasClasses = useEditor((s) => !!s.workspace.label_schema.classes?.length);
  const quote = useCallback(
    (label: Label) => (label.kind === "span" ? quoted(passage, label.data) : ""),
    [passage],
  );
  const small = useSmall();
  const page = useRef<HTMLDivElement>(null);
  useReadingKeys(() => page.current);
  const linkMode = useEditor((s) => s.linkMode);
  const begun = useEditor((s) => s.linking !== null);
  // The classes stand above the words, so that they hide nothing people have not read yet.
  const isLarge = useEditor((s) => (s.workspace.label_schema.classes?.length ?? 0) > 10);
  const inspector = (
    <Inspector
      belowList={!small}
      details={(label) => <p className="line-clamp-3 text-caption text-ink-3">{quote(label)}</p>}
    />
  );
  return (
    <EditorFrame
      peek={hasClasses ? 70 : undefined}
      thumb={(openPanel) => (
        <ThumbBar onDetails={openPanel}>
          <Find />
          <TextSize />
        </ThumbBar>
      )}
      bar={
        <>
          <Find />
          <TextSize />
        </>
      }
      panel={
        <>
          {small && <div className="in-data-[size=peek]:hidden">{inspector}</div>}
          <Suggestions />
          <Compare />
          <ItemQuestions />
          {!small && <Classes />}
          {!small && <Relations describe={quote} />}
          {hasClasses && (
            <LabelList
              describe={quote}
              empty={
                small
                  ? "Nothing is labeled yet. Tap a word, then its class."
                  : "Nothing is labeled yet. Select words, then choose their class. Or click a word and press the number of its class."
              }
            />
          )}
          {small ? (
            <>
              <Relations describe={quote} />
              <Classes />
            </>
          ) : (
            inspector
          )}
        </>
      }
    >
      <div ref={page} data-page className="h-full overflow-y-auto bg-surface">
        <Legend />
        <SpanText
          text={text}
          className={cn(
            "mx-auto box-content px-10 pb-[40vh] max-md:px-6 max-md:pt-14",
            isLarge ? "pt-32" : "pt-18",
          )}
        />
        {linkMode && !small && (
          <Hint
            text={`${linkHint(linkMode, begun, "Click")}. ${linkMode === "same" && begun ? "Shift+R begins another, " : ""}Escape ends`}
            busy
            touch
          />
        )}
        {!text && <p className="pt-24 text-center text-ink-3">This text is empty.</p>}
      </div>
    </EditorFrame>
  );
}

/** The words of a label on one line. */
export function quoted(passage: Passage, { start, end }: { start: number; end: number }): string {
  const units = { start: passage.toUnits(start), end: passage.toUnits(end) };
  const words = passage.text.slice(units.start, Math.min(units.end, units.start + 200));
  return words.replace(/\s+/g, " ");
}

/** Smaller and larger text. */
export function TextSize() {
  const { size, change } = useTextSize();
  useShortcuts([
    { keys: "-", label: "Smaller text", group: "View", run: () => change(-1) },
    { keys: ["+", "="], label: "Larger text", group: "View", run: () => change(1) },
  ]);
  return (
    <>
      <IconButton
        icon={AArrowDown}
        label="Smaller text"
        keys="-"
        disabled={!canChangeSize(size, -1)}
        onClick={() => change(-1)}
      />
      <IconButton
        icon={AArrowUp}
        label="Larger text"
        keys="+"
        disabled={!canChangeSize(size, 1)}
        onClick={() => change(1)}
      />
    </>
  );
}

/** Tells the labels of somebody else from the current ones. */
function Legend() {
  const others = useEditor((s) => s.workspace.others);
  const comparing = useEditor((s) => s.comparing);
  const { shown } = useSession();
  const current = others.find((o) => o.assignment_id === shown);
  const index = others.findIndex((o) => o.assignment_id === comparing);
  const other = others[index];
  if (!other) return null;
  return (
    <p className="sticky top-0 z-20 flex justify-center gap-5 border-b bg-surface py-1.5 text-caption text-ink-2">
      <span className="flex items-center gap-1.5">
        <span className="h-3 w-5 rounded-xs bg-pressed shadow-[0_2px_0_var(--ink-3)]" aria-hidden />
        {current?.user?.name ?? current?.origin ?? "These labels"}
      </span>
      <span className="flex items-center gap-1.5">
        <span
          className="h-3.5 w-5 rounded-xs border-[1.5px] border-ink-3 border-dotted"
          aria-hidden
        />
        {other.user?.name ?? other.origin ?? `Person ${index + 1}`}
      </span>
    </p>
  );
}
