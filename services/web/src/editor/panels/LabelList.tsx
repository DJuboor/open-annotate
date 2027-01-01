/** Every label of the task. Selecting here selects in the work, and the other way round. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { Eye, EyeOff, ListFilter, Sparkles, Trash2, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";
import { CROWD } from "@/lib/labels";
import { useMedia } from "@/lib/media";
import { IconButton, OptionList, Popover, Swatch, TextButton } from "@/ui";
import {
  useClasses,
  useEditor,
  useNumbers,
  useOutdated,
  useProblems,
  useSession,
} from "../context";
import { isSuggestion, type Label, type ObjectClass } from "../types";
import { PanelSection } from "./Section";
import { useWritten } from "./whose";

const LINE = 20; // pixels for each value that somebody else wrote
const MANY = 12; // from here on it helps to see only some of them
/** What to show of a long list: one class, or one of these. */
const OPEN = "open";
const WRONG = "wrong";

export function LabelList({
  title = "Labels",
  describe,
  onPick,
  onOpen,
  empty,
  note,
  order,
  heading,
  numbered = true,
}: {
  title?: string;
  /** All labels as they should be listed. Without it, in the order they were made. */
  order?: readonly Label[];
  /** Goes above the first of the labels for which it is the same, such as "Page 3". */
  heading?: (label: Label) => string;
  /** What tells one label from another: its size, its text, its time. */
  describe: (label: Label) => ReactNode;
  /** One label was chosen here, and it may be out of sight. */
  onPick?: (label: Label) => void;
  /** A double click: go to the label. */
  onOpen?: (label: Label) => void;
  empty: ReactNode;
  /** About all labels, above the first one. */
  note?: ReactNode;
  /** Counts the labels of each class. Not where there are thousands, told apart by their time. */
  numbered?: boolean;
}) {
  const session = useSession();
  const classes = useClasses();
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const hovered = useEditor((s) => s.hovered);
  const hidden = useEditor((s) => s.hidden);
  const readOnly = useEditor((s) => s.readOnly);
  const problems = useProblems();
  const wrong = useMemo(() => new Set(problems.map((p) => p.annotation_id)), [problems]);
  // Labels whose class is gone come first, because nothing can be submitted before they have another.
  const outdated = useOutdated();
  const old = useMemo(() => new Set(outdated.map((p) => p.annotation_id)), [outdated]);
  const [only, setOnly] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const row = useMedia("(pointer: coarse)") ? 44 : 32;
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);

  const numbers = useNumbers();
  const writtenAbout = useWritten();
  // biome-ignore lint/correctness/useExhaustiveDependencies: headings follow from the labels
  const rows = useMemo(() => {
    const made = order ?? [...numbers.keys()].map((id) => labels.get(id)!);
    const all = old.size
      ? [...made.filter((l) => old.has(l.id)), ...made.filter((l) => !old.has(l.id))]
      : made;
    const listed = only ? all.filter((l) => isOf(l, only, wrong)) : all;
    return listed.map((label, i) => {
      const headingOf = (l: Label) => (old.has(l.id) ? undefined : heading?.(l));
      const above = headingOf(label);
      const starts = above !== undefined && (!i || headingOf(listed[i - 1]!) !== above);
      return {
        label,
        number: numbers.get(label.id),
        above: starts ? above : undefined,
        written: writtenAbout(label),
      };
    });
  }, [numbers, labels, order, only, only === WRONG && wrong, old, writtenAbout]);
  const choices = useMemo(() => {
    const counts = new Map<string, number>([
      [OPEN, 0],
      [WRONG, 0],
    ]);
    const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const id of numbers.keys()) {
      const label = labels.get(id)!;
      if (isOf(label, OPEN, wrong)) add(OPEN);
      if (isOf(label, WRONG, wrong)) add(WRONG);
      add(label.class_id);
    }
    return [...counts].filter(([, n]) => n > 0);
  }, [numbers, labels, wrong]);
  const nameOf = (choice: string) =>
    choice === OPEN
      ? "Not checked yet"
      : choice === WRONG
        ? "Needs attention"
        : session.nameOf(choice);

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => {
      const { above, written } = rows[i]!;
      return row + (above === undefined ? 0 : 32) + written.length * LINE;
    },
    overscan: 10,
    getItemKey: (i) => rows[i]!.label.id,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: what is in a row makes it higher
  useEffect(() => virtual.measure(), [rows, virtual, row]);

  // Show the row of what was just selected in the work, also when its details take some room.
  const last = [...selected].at(-1);
  const height = virtual.scrollRect?.height;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a lower list may hide the row
  useEffect(() => {
    const index = last ? rows.findIndex((r) => r.label.id === last) : -1;
    if (index >= 0) virtual.scrollToIndex(index, { align: "auto" });
  }, [last, rows, virtual, height]);

  const pick = (id: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    if (event.shiftKey && anchor.current) {
      const at = (x: string) => rows.findIndex((r) => r.label.id === x);
      const [from, to] = [at(anchor.current), at(id)].sort((a, b) => a - b) as [number, number];
      session.select(rows.slice(from, to + 1).map((r) => r.label.id));
    } else {
      anchor.current = id;
      if (event.metaKey || event.ctrlKey) return session.select([id], "toggle");
      session.select([id]);
      onPick?.(labels.get(id)!);
    }
  };

  const isOff = [...hidden].some((id) => labels.has(id));

  if (!rows.length && !classes.size) return null; // there are only questions to answer
  return (
    <PanelSection
      title={title}
      count={only ? `${rows.length} of ${numbers.size}` : rows.length}
      className={cn("flex-auto max-md:min-h-[50dvh]", rows.length > 0 && "min-h-32")}
      actions={
        (numbers.size > MANY || only) && (
          <Popover
            open={choosing}
            onOpenChange={setChoosing}
            align="end"
            className="flex w-64 flex-col p-0"
            trigger={
              <IconButton
                icon={ListFilter}
                label="Show only some"
                size="xs"
                pressed={only !== null}
              />
            }
          >
            <OptionList
              className="max-h-80"
              placeholder="Show only"
              chosen={new Set(only ? [only] : [])}
              options={choices.map(([value, note]) => ({ value, text: nameOf(value), note }))}
              onPick={(value) => {
                setOnly(value === only ? null : value);
                setChoosing(false);
              }}
            />
          </Popover>
        )
      }
    >
      {only && (
        <p className="flex items-center gap-2 px-4 pb-2 text-caption text-ink-2">
          <span className="min-w-0 flex-1 truncate">Only {nameOf(only)}</span>
          <TextButton onClick={() => setOnly(null)}>Show all</TextButton>
        </p>
      )}
      {isOff && (
        <p className="flex items-center gap-2 px-4 pb-2 text-caption text-ink-2">
          <span className="min-w-0 flex-1 truncate">Some labels are hidden</span>
          <TextButton
            onClick={() =>
              session.store.setState({
                hidden: new Set([...hidden].filter((id) => !labels.has(id))),
              })
            }
          >
            Show them
          </TextButton>
        </p>
      )}
      {note && <p className="flex items-center gap-2 px-4 pb-2 text-caption text-ink-2">{note}</p>}
      {rows.length === 0 && !only && <p className="px-4 pb-3 text-caption text-ink-3">{empty}</p>}
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-2"
        onPointerLeave={() => session.hover(null)}
      >
        <ul className="relative" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map(({ index, key, start }) => {
            const { label, number, above, written } = rows[index]!;
            const owner = classes.get(label.class_id);
            const off = hidden.has(label.id) || hidden.has(label.class_id);
            return (
              <li
                key={key}
                className="group absolute inset-x-0 top-0"
                style={{ transform: `translateY(${start}px)` }}
                onPointerEnter={() => session.hover(label.id)}
              >
                {above !== undefined && (
                  <p className="flex h-8 items-end px-2.5 pb-1 text-caption text-ink-3">{above}</p>
                )}
                <button
                  type="button"
                  aria-pressed={selected.has(label.id)}
                  onClick={(e) => pick(label.id, e)}
                  onDoubleClick={() => onOpen?.(label)}
                  className={cn(
                    "flex h-8 w-full items-center gap-2.5 rounded-sm -outline-offset-2 px-2.5 text-left pointer-coarse:h-11",
                    selected.has(label.id) && "pointer-coarse:pr-22",
                    hovered === label.id && "bg-hover",
                    selected.has(label.id) && "bg-accent-soft",
                  )}
                >
                  <Swatch
                    color={owner?.color ?? "var(--ink-4)"}
                    className={cn(off && "opacity-30")}
                  />
                  {label.kind === "span" ? (
                    // Words tell labels apart better than the name and number of their class.
                    (classes.size > 1 || !owner) && (
                      <span className="order-1 max-w-2/5 shrink-0 truncate text-caption text-ink-3">
                        {session.nameOf(label.class_id)}
                      </span>
                    )
                  ) : (
                    <span className={cn("shrink-0 whitespace-nowrap", off && "text-ink-3")}>
                      {session.nameOf(label.class_id)}{" "}
                      {numbered && <span className="num text-ink-3">{number}</span>}
                    </span>
                  )}
                  <Says label={label} owner={owner}>
                    {!old.has(label.id)
                      ? describe(label)
                      : owner
                        ? "Not marked this way any more"
                        : "Not used any more"}
                  </Says>
                  {wrong.has(label.id) && (
                    <TriangleAlert
                      className="order-1 size-3.5 shrink-0 text-bad"
                      aria-label="Needs attention"
                    />
                  )}
                  {isSuggestion(label) && (
                    <span
                      className="num order-1 flex shrink-0 items-center gap-1 text-caption text-ink-3 group-hover:hidden"
                      title={`Suggested by ${session.suggestedBy(label.id) ?? "a model"}`}
                    >
                      <Sparkles className="size-3" aria-hidden />
                      {label.confidence != null && percent(label.confidence)}
                    </span>
                  )}
                </button>
                {written.length > 0 && (
                  <ul className="pr-2.5 pl-8 text-caption text-ink-3">
                    {written.map(({ attribute, who, value }) => (
                      <li
                        key={`${attribute}/${who}`}
                        title={value ?? undefined}
                        className="truncate"
                        style={{ height: LINE }}
                      >
                        {attribute && `${attribute}, `}
                        {who}: <bdi className="text-ink">{value ?? "nothing"}</bdi>
                      </li>
                    ))}
                  </ul>
                )}
                <span
                  style={{ bottom: written.length * LINE }}
                  className={cn(
                    "absolute right-1 mb-1 hidden rounded-xs group-focus-within:flex group-hover:flex pointer-coarse:right-0 pointer-coarse:mb-0 pointer-fine:bg-surface",
                    selected.has(label.id) && "pointer-coarse:flex",
                    hidden.has(label.id) && "flex",
                  )}
                >
                  <button
                    type="button"
                    aria-label={hidden.has(label.id) ? "Show" : "Hide"}
                    onClick={() => session.toggleHidden(label.id)}
                    className="grid size-6 place-items-center text-ink-3 hover:text-ink pointer-coarse:size-11"
                  >
                    {hidden.has(label.id) ? (
                      <EyeOff className="size-3.5" aria-hidden />
                    ) : (
                      <Eye className="size-3.5" aria-hidden />
                    )}
                  </button>
                  {!readOnly && (
                    <button
                      type="button"
                      aria-label="Delete"
                      onClick={() => session.remove([label.id])}
                      className="grid size-6 place-items-center text-ink-3 hover:text-bad pointer-coarse:size-11"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </PanelSection>
  );
}

/** The flags of a label that are on, because they set it apart, and then what else there is. */
function Says({
  label,
  owner,
  children,
}: {
  label: Label;
  owner: ObjectClass | undefined;
  children: ReactNode;
}) {
  const on = (owner?.attributes ?? []).filter(
    (a) => a.type === "boolean" && label.attributes[a.id] === true,
  );
  // A crowd is the first thing to know about a label.
  on.sort((a, b) => Number(CROWD.includes(b.id)) - Number(CROWD.includes(a.id)));
  const names = on.map((a) => a.name).join(", ");
  return (
    <span
      title={names || undefined}
      className={cn("min-w-0 flex-1 truncate", label.kind !== "span" && "text-caption text-ink-3")}
    >
      {names && <span className="font-[540] text-ink-2">{names}</span>}
      {names && children ? " · " : ""}
      {children}
    </span>
  );
}

/** Whether a label belongs to what somebody wants to see. */
function isOf(label: Label, only: string, wrong: ReadonlySet<string | null>): boolean {
  if (only === OPEN) return isSuggestion(label);
  if (only === WRONG) return wrong.has(label.id);
  return label.class_id === only;
}
