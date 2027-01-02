/** Labels on the words of a text, links between them, and questions about it. */
import { AArrowDown, AArrowUp, CopyCheck, X } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Kbd } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import {
  Attributes,
  Card,
  Compare,
  ItemQuestions,
  Marks,
  Suggestions,
  useChosen,
  useRight,
} from "../panels";
import { Selected } from "../panels/Selected";
import { useReadingKeys } from "../reading";
import { useSight } from "../review/hooks";
import { CALLS, CallsContext } from "../review/words";
import type { Label, Labels } from "../types";
import { Corner, WorkBar } from "../WorkBar";
import { Find } from "./Find";
import { labelEverywhere } from "./keys";
import {
  activeClass,
  canChangeSize,
  mark,
  markingOf,
  reveal,
  type Span,
  setCursor,
  useMarking,
  useTextSize,
} from "./marking";
import { type Passage, passageOf, type Range } from "./passage";
import { SpanText } from "./SpanText";
import { ThumbBar } from "./ThumbBar";

const SCREEN = 1200; // characters; a longer text has a button to search it, and every text the key

/** The labels as they stand in the text. */
const inText = (labels: Labels): Span[] =>
  [...labels.values()]
    .filter((l) => l.kind === "span")
    .sort((a, b) => a.data.start - b.data.start || a.data.end - b.data.end);

export default function TextEditor() {
  const session = useSession();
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
  const labels = useEditor((s) => s.labels);
  const order = useMemo(() => inText(labels), [labels]);
  const show = (label: Label) => reveal(session, label);
  useSight((sight) => sight?.labels[0] && show(sight.labels[0]));
  const { onRight, onCheck } = useRight(
    (label) => label && show(label),
    () => markingOf(session).getState().cursor !== null,
    inText,
  );
  const { size, change } = useTextSize();
  useShortcuts([
    { keys: "-", label: "Smaller text", group: "View", run: () => change(-1) },
    { keys: ["+", "="], label: "Larger text", group: "View", run: () => change(1) },
  ]);
  const cursor = useMarking((s) => s.cursor);
  const near = useMarking((s) => s.near);
  // The classes stand above the words, so that they hide nothing people have not read yet.
  const isLarge = useEditor((s) => (s.workspace.label_schema.classes?.length ?? 0) > 10);
  const calls = useMemo(() => ({ ...CALLS, quote }), [quote]);
  return (
    <CallsContext value={calls}>
      <EditorFrame
        peek={hasClasses ? 70 : undefined}
        thumb={(openPanel) => (
          <ThumbBar onDetails={openPanel}>
            <Find />
            <IconButton
              icon={AArrowDown}
              label="Smaller text"
              disabled={!canChangeSize(size, -1)}
              onClick={() => change(-1)}
            />
            <IconButton
              icon={AArrowUp}
              label="Larger text"
              disabled={!canChangeSize(size, 1)}
              onClick={() => change(1)}
            />
          </ThumbBar>
        )}
        bar={<Find isOnlyKey={text.length < SCREEN} />}
        corner={<Corner zoom={{ in: () => change(1), out: () => change(-1) }} />}
        next={
          hasClasses && (
            <>
              {/* Nothing else comes next while the classes stand at the words. */}
              {!(cursor && near) && (
                <WorkBar
                  doing={cursor && <Words passage={passage} range={cursor} />}
                  selected={
                    <Selected actions={<Everywhere passage={passage} />} onRight={onRight} />
                  }
                  onCheck={onCheck}
                  hint="Select words"
                />
              )}
            </>
          )
        }
        panel={
          <>
            {small && <Suggestions {...{ onCheck, onRight }} />}
            {small && <Details />}
            <Compare />
            <Marks describe={quote} order={order} onPick={show} />
            <ItemQuestions />
          </>
        }
      >
        <div ref={page} data-page className="h-full overflow-y-auto bg-surface">
          <Legend />
          <SpanText
            passage={passage}
            className={cn(
              "mx-auto box-content px-10 pb-[40vh] max-md:px-6 max-md:pt-14",
              isLarge ? "pt-32" : "pt-18",
            )}
          />
          {!text && <p className="pt-24 text-center text-ink-3">Empty</p>}
        </div>
      </EditorFrame>
    </CallsContext>
  );
}

/** Words without a class that keys chose, or that the mouse has left. */
function Words({ passage, range }: { passage: Passage; range: Range }) {
  const session = useSession();
  const marking = markingOf(session);
  const active = useEditor(() => activeClass(session));
  return (
    <>
      <span className="mr-2 min-w-0 max-w-80 truncate">{passage.slice(range)}</span>
      <IconButton icon={X} label="Cancel" keys="escape" onClick={() => setCursor(session, null)} />
      <Button
        size="sm"
        variant="primary"
        className="ml-1"
        onClick={() => {
          if (!mark(session, "", passage, range)) marking.setState({ near: "mouse" });
        }}
      >
        {active?.name ?? "Choose class"}
        <Kbd keys="enter" inverted className="pointer-coarse:hidden" />
      </Button>
    </>
  );
}

/** Gives the class of the selected label to the same words elsewhere, where there are any. */
function Everywhere({ passage }: { passage: Passage }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const [label, more] = useChosen();
  if (readOnly || more || label?.kind !== "span") return null;
  if (passage.same(passage.unitsOf(label.data)).length < 2) return null;
  return (
    <IconButton
      icon={CopyCheck}
      label="Label everywhere"
      keys="a"
      onClick={() => labelEverywhere(session, label)}
    />
  );
}

/** What is asked about the selected label, in the sheet of a phone. */
function Details() {
  const classes = useClasses();
  const [label, more] = useChosen();
  const owner = classes.get(label?.class_id ?? "");
  if (!label || more || !owner?.attributes?.length) return null;
  return (
    <Card label="What is selected" title={owner.name} className="shrink-0">
      <div className="px-3.5 pb-3.5">
        <Attributes owner={owner} labels={[label]} />
      </div>
    </Card>
  );
}

/** The words of a label on one line. */
export function quoted(passage: Passage, label: Range): string {
  const { start, end } = passage.unitsOf(label);
  const words = passage.text.slice(start, Math.min(end, start + 200));
  return words.replace(/\s+/g, " ");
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
