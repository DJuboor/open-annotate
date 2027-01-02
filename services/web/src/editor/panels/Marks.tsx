/**
 * What is marked, in one list: the classes to choose from, and behind the number of each its
 * labels. Digits choose the first ten classes that show, Shift and a digit opens a group, and "c"
 * finds one by its name or by what it means. While something is selected the list shows its class,
 * and choosing another one changes it.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, Ellipsis, Eye, EyeOff, Plus, Trash2, TriangleAlert } from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { CROWD, type Remark } from "@/lib/labels";
import { useMedia } from "@/lib/media";
import { bringIntoSight } from "@/lib/scroll";
import { useShortcuts } from "@/lib/shortcuts";
import { AlsoCalled, inkOn, Kbd, Menu, SearchInput, Swatch, search, Tooltip } from "@/ui";
import { useEditor, useNumbers, useOutdated, useProblems, useSession } from "../context";
import { useClassAsked } from "../review/hooks";
import { isSuggestion, type Label, type ObjectClass } from "../types";
import { useChosen } from "./Attributes";
import { type ClassRow, useClassRows, useClassTree, useKeptDigits } from "./classList";
import { useLikelyChosen } from "./likely";
import { Relations } from "./Relations";
import { REMARKS, type Remarks, useRemarks } from "./remarks";
import { Card } from "./Section";
import { useWritten } from "./whose";

const SHOWN = 200; // classes; nobody scrolls through more, and they would slow down every change
const LINE = 20; // pixels for each value that somebody else wrote
const MANY = 16; // classes; fewer are all in sight, and need no field to find one
const READABLE = 24; // labels with words, which are all in sight then

/** The classes whose labels somebody opened or folded. They stay so in the next task. */
const unfolded = new Map<string, boolean>();

interface OfLabels {
  /** What tells one label from another: its words, or its time. Without it, its number does. */
  describe?: (label: Label) => ReactNode;
  /** What stands for one without words, where its time says more than its number. */
  instead?: (label: Label) => ReactNode;
  /** What stands at its right, such as the page it is on. */
  note?: (label: Label) => ReactNode;
  /** One label was chosen here, and it may be out of sight. */
  onPick?: (label: Label) => void;
  /** A double click: go to the label. */
  onOpen?: (label: Label) => void;
}

export function Marks({
  digits: isTheirs = true,
  listed = true,
  order,
  ...ofLabels
}: OfLabels & {
  /** Off while digits mean something else, such as answers. */
  digits?: boolean;
  /** Off where the work lists its labels itself. Then a class only has its number here. */
  listed?: boolean;
  /** All labels as they should be listed. Without it, in the order they were made. */
  order?: readonly Label[];
}) {
  const session = useSession();
  const tree = useClassTree();
  const rows = useClassRows();
  const remarks = useRemarks();
  const readOnly = useEditor((s) => s.readOnly);
  const picked = useEditor((s) => (s.readOnly ? null : s.activeClass));
  const digits = !useEditor((s) => s.answering) && isTheirs;
  useLikelyChosen();
  useKeptDigits(rows);
  const [finding, setFinding] = useState(false);
  const [words, setWords] = useState("");
  const [at, setAt] = useState(0);
  const field = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const markable = useMemo(() => tree.filter((t) => t.item.kinds.length), [tree]);
  const labelsOf = useLabelsOf(order);
  const { describe } = ofLabels;
  // Words are what people compare with the work, so they are in sight while they are few.
  const isRead = useMemo(() => {
    const all = listed ? [...labelsOf.values()].flat() : [];
    return all.length <= READABLE && all.some((l) => !!describe?.(l));
  }, [labelsOf, describe, listed]);
  const wanted = words.trim();
  const shown = useMemo((): ClassRow[] => {
    if (!wanted) return rows;
    const known = new Map(rows.map((r) => [r.item.id, r]));
    return search(
      markable.map(({ item }) => ({ item, text: item.name, hint: item.description ?? "" })),
      wanted,
    ).map(({ item }) => ({ item, depth: 0, count: known.get(item.id)?.count ?? 0 }));
  }, [rows, markable, wanted]);
  // What is selected has a class too, and that is the one to see then. So has what is asked about.
  const chosen = useChosen();
  const asked = useClassAsked();
  const active = chosen.length
    ? chosen.every((l) => l.class_id === chosen[0]!.class_id)
      ? chosen[0]!.class_id
      : null
    : asked === undefined
      ? picked
      : asked;

  const stop = () => {
    setWords("");
    setAt(0);
    setFinding(false);
    field.current?.querySelector("input")?.blur();
  };
  const pick = (id: string) => {
    session.pickClass(id);
    stop();
  };
  /** The field stays open, because there is often more than one class to say this about. */
  const say = ({ item, count }: ClassRow, what = remarks.fitting(count)) => {
    if (what) remarks.toggle(item.id, what);
    setWords("");
    setAt(0);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && shown.length) setAt((at + step + shown.length) % shown.length);
    else if (event.key === "Enter" && shown[at] && !shown[at].group) {
      if (event.shiftKey && remarks.offered.length) say(shown[at]);
      else pick(shown[at].item.id);
    } else if (event.key === "Escape") stop();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  useShortcuts(
    [
      ...rows.flatMap(({ item, digit, group }) => {
        const keys = group ? group.keys : digit;
        if (!keys) return [];
        return {
          keys,
          label: item.name,
          group: "Classes",
          when: () => !!group || digits,
          run: () => (group ? session.openGroup(item.id) : session.pickClass(item.id)),
        };
      }),
      {
        keys: "c",
        label: "Find a class",
        group: "Classes",
        run: () => {
          // At once, because the first letters of a name come right behind the key.
          flushSync(() => setFinding(true));
          field.current?.querySelector("input")?.select();
        },
      },
    ],
    !readOnly && markable.length > 0,
  );

  const list = useRef<HTMLUListElement>(null);
  const opened = useEditor((s) => s.openGroup);
  // A group that somebody opens comes into sight as far as it fits, and always its beginning.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when a group is opened
  useEffect(() => {
    const from = shown.findIndex((r) => r.item.id === opened);
    if (from < 0) return;
    const after = shown.findIndex((r, i) => i > from && r.depth <= shown[from]!.depth);
    const items = list.current!.querySelectorAll("li[data-class]");
    for (const at of [after < 0 ? items.length - 1 : after - 1, from]) bringIntoSight(items[at]!);
  }, [opened]);

  const firstOther = shown.findIndex((r) => !r.isLikely);
  const current = rows.find((r) => r.item.id === active);
  useShortcuts(
    [
      {
        keys: "n",
        label: "None here, or some missing",
        group: "Classes",
        run: () => current && say(current),
      },
    ],
    !readOnly && remarks.offered.length > 0,
  );

  if (!markable.length && !labelsOf.size) return null;
  return (
    <Card
      label="What is marked"
      // Beside many questions it keeps room for its first rows.
      style={{ minHeight: `min(${shown.length * 2 + 0.75}rem, 12rem)` }}
    >
      {(markable.length > MANY || finding) && (
        <div ref={field} className="group/find shrink-0 px-1.5 pt-1.5">
          <SearchInput
            size="xs"
            className="w-full"
            placeholder="Find a class"
            value={words}
            onChange={(text) => {
              setWords(text);
              setAt(0);
            }}
            onKeyDown={onKeyDown}
          />
          {remarks.offered.length > 0 && !readOnly && (
            <p className="hidden px-1 pt-1.5 text-caption text-ink-3 group-focus-within/find:block pointer-coarse:hidden">
              <Kbd keys="enter" /> mark, <Kbd keys="shift+enter" /> none here
            </p>
          )}
        </div>
      )}
      <div
        ref={scroller}
        className="relative min-h-0 overflow-y-auto p-1.5"
        onPointerLeave={() => session.hover(null)}
      >
        {shown.length === 0 && <p className="px-2 py-1.5 text-ink-3">No such class.</p>}
        <ul ref={list}>
          <Gone labelsOf={labelsOf} />
          {shown.slice(0, SHOWN).map((row, i) => (
            <Fragment key={row.item.id}>
              {firstOther > 0 && (i === 0 || i === firstOther) && (
                <li className="px-2 pt-2.5 pb-1 text-caption text-ink-3 first:pt-1">
                  {i ? "All others" : "Perhaps here"}
                </li>
              )}
              {row.group ? (
                <Heading row={row} group={row.group} />
              ) : (
                <Row
                  row={row}
                  isActive={active === row.item.id}
                  digits={digits && !readOnly}
                  marked={!!wanted && i === at}
                  onPick={pick}
                  wanted={wanted}
                  remarks={remarks}
                  onSay={(what) => say(row, what)}
                  labels={labelsOf.get(row.item.id) ?? NONE}
                  isRead={isRead}
                  listed={listed}
                  ofLabels={ofLabels}
                  scroller={scroller}
                />
              )}
            </Fragment>
          ))}
          {shown.length > SHOWN && (
            <li className="px-2 py-2 text-caption text-ink-3">{shown.length - SHOWN} more</li>
          )}
        </ul>
        <Relations describe={ofLabels.describe} />
      </div>
    </Card>
  );
}

const NONE: readonly Label[] = [];

/** The labels of each class, in the order they are listed. */
function useLabelsOf(order?: readonly Label[]): ReadonlyMap<string, readonly Label[]> {
  const labels = useEditor((s) => s.labels);
  const numbers = useNumbers();
  return useMemo(() => {
    const found = new Map<string, Label[]>();
    for (const label of order ?? [...numbers.keys()].map((id) => labels.get(id)!)) {
      const own = found.get(label.class_id);
      if (own) own.push(label);
      else found.set(label.class_id, [label]);
    }
    return found;
  }, [labels, numbers, order]);
}

/** Labels whose class is gone. Nothing can be submitted before they have another. */
function Gone({ labelsOf }: { labelsOf: ReadonlyMap<string, readonly Label[]> }) {
  const session = useSession();
  const outdated = useOutdated();
  const [first] = outdated;
  if (!first || !labelsOf.size) return null;
  return (
    <li>
      <button
        type="button"
        onClick={() => first.annotation_id && session.select([first.annotation_id])}
        className="flex h-8 w-full items-center gap-2.5 rounded-sm px-1.5 text-left font-[560] text-bad hover:bg-bad-soft pointer-coarse:h-11"
      >
        <TriangleAlert aria-hidden className="mx-0.75 size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">Needs another class</span>
        <span className="num pr-1 text-caption">{outdated.length}</span>
      </button>
    </li>
  );
}

function Heading({ row, group }: { row: ClassRow; group: NonNullable<ClassRow["group"]> }) {
  const session = useSession();
  const folds = !!group.keys || !group.open;
  return (
    <li data-class>
      <button
        type="button"
        disabled={!folds}
        aria-expanded={folds ? group.open : undefined}
        title={row.item.description ?? undefined}
        onClick={() => session.openGroup(group.open ? "" : row.item.id)}
        style={{ paddingLeft: 6 + row.depth * 14 }}
        className="flex h-8 w-full items-center gap-2 rounded-sm pr-2 text-left text-caption text-ink-3 transition-colors enabled:hover:bg-hover pointer-coarse:h-11"
      >
        {folds && (
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 transition-[rotate]", group.open && "rotate-90")}
          />
        )}
        <span className="min-w-0 flex-1 truncate">{row.item.name}</span>
        {!group.open && row.count > 0 && <span className="num">{row.count}</span>}
        {group.keys && (
          <span className="pointer-coarse:hidden">
            <Kbd keys={group.keys} />
          </span>
        )}
      </button>
    </li>
  );
}

/** The color of a class, with the digit that chooses it. */
function ClassKey({ color, digit, off }: { color: string; digit?: string; off?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn("grid size-5 shrink-0 place-items-center", off && "opacity-35")}
    >
      {digit ? (
        <span
          className="num grid size-5 place-items-center rounded-[6px] font-[650] text-[0.6875rem] leading-none pointer-coarse:size-3 pointer-coarse:rounded-[4px] pointer-coarse:text-[0px]"
          style={{ background: color, color: inkOn(color) }}
        >
          {digit}
        </span>
      ) : (
        <Swatch color={color} className="size-3" />
      )}
    </span>
  );
}

function Row({
  row: { item, depth, digit, count, isNext },
  isActive,
  digits,
  marked,
  wanted,
  remarks,
  onSay,
  onPick,
  labels,
  isRead,
  listed,
  ofLabels,
  scroller,
}: {
  row: ClassRow;
  isActive: boolean;
  digits: boolean;
  remarks: Remarks;
  onSay: (what: Remark) => void;
  /** The one that Enter chooses. */
  marked: boolean;
  /** What somebody types. What a class means is below its name then, where it may be found. */
  wanted: string;
  onPick: (id: string) => void;
  labels: readonly Label[];
  /** Its labels have words to read, and are open until somebody folds them. */
  isRead: boolean;
  listed: boolean;
  ofLabels: OfLabels;
  scroller: RefObject<HTMLElement | null>;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const off = useEditor((s) => s.hidden.has(item.id));
  const someOff = useEditor((s) => s.hidden.size > 0 && labels.some((l) => s.hidden.has(l.id)));
  const [chosen, setChosen] = useState(unfolded.get(item.id));
  const isOpen = listed && (chosen ?? (isRead && count > 1));
  const problems = useProblems();
  const wrong = useMemo(() => {
    const ids = new Set(problems.map((p) => p.annotation_id));
    return labels.filter((l) => ids.has(l.id));
  }, [problems, labels]);
  const said = remarks.of(item.id);
  const canSay = remarks.offered.length > 0 && !readOnly;
  const place = useRef<HTMLLIElement>(null);
  const isChosen = isActive && !wanted;
  const wasChosen = useRef(isChosen);
  useEffect(() => {
    // Also what was just chosen by name or key, because the other classes are above it again.
    if (marked || (isChosen && !wasChosen.current)) bringIntoSight(place.current!);
    wasChosen.current = isChosen;
  }, [marked, isChosen]);
  const unfold = () => {
    unfolded.set(item.id, !isOpen);
    setChosen(!isOpen);
  };
  const show = () => {
    const { hidden } = session.state;
    const mine = new Set(labels.map((l) => l.id));
    if (off) session.toggleHidden(item.id);
    else if (someOff)
      session.store.setState({ hidden: new Set([...hidden].filter((id) => !mine.has(id))) });
    else session.toggleHidden(item.id);
  };
  // One label that says something needs no second row for it.
  const says = count === 1 && !isOpen && labels[0] && ofLabels.describe?.(labels[0]);
  const beside = says && ofLabels.note?.(labels[0]!);
  const isOff = off || someOff;
  return (
    <li ref={place} data-class className="group/class relative">
      <Tooltip content={wanted ? null : item.description} side="left">
        <button
          type="button"
          aria-pressed={isActive}
          disabled={readOnly && !says}
          onClick={(e) => {
            // What a label says leads to it, and for who only looks the whole row does.
            const leads = says && (readOnly || (e.target as Element).closest("[data-says]"));
            if (!leads) return onPick(item.id);
            session.select([labels[0]!.id]);
            ofLabels.onPick?.(labels[0]!);
          }}
          style={{ paddingLeft: 6 + depth * 14 }}
          className={cn(
            "flex min-h-8 w-full items-center gap-2.5 rounded-sm -outline-offset-2 text-left font-[520] transition-colors enabled:hover:bg-hover pointer-coarse:min-h-11",
            says
              ? "pr-7.5 pointer-coarse:pr-12"
              : count > 0
                ? "pr-13 pointer-coarse:pr-16"
                : "pr-2",
            isActive && "bg-accent-soft text-accent-ink enabled:hover:bg-accent-soft",
            marked && "bg-hover",
          )}
        >
          {isNext ? (
            <span className="grid size-5 shrink-0 place-items-center text-ink-3">
              <Plus aria-hidden className="size-3.5" />
            </span>
          ) : (
            <ClassKey
              color={item.color}
              digit={digits ? digit : undefined}
              off={off || said === "absent"}
            />
          )}
          {/* What a label says is at the right, or below the name where both have no room. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 py-1">
            <span
              className={cn(
                "min-w-0 max-w-full flex-auto truncate",
                (off || isNext || said === "absent") && "text-ink-3",
              )}
            >
              {item.name}
              <AlsoCalled name={item.name} typed={wanted} />
              {wanted && item.description && (
                <span className="block truncate font-[450] text-caption text-ink-3">
                  {item.description}
                </span>
              )}
            </span>
            {says && (
              <span
                data-says
                title={typeof says === "string" ? says : undefined}
                className="max-w-full truncate font-[450] text-caption text-ink-2 hover:text-ink"
              >
                {says}
                {beside && <span className="num ml-1.5 text-ink-3">{beside}</span>}
              </span>
            )}
          </span>
          {said && (
            <span className="shrink-0 rounded-xs bg-pressed px-1.5 py-0.5 font-[520] text-ink-2 text-micro">
              {REMARKS[said].short}
            </span>
          )}
        </button>
      </Tooltip>
      <span className="absolute top-1 right-1 flex items-center pointer-coarse:top-0 pointer-coarse:right-0">
        {wrong.length > 0 && (
          <button
            type="button"
            aria-label={`${plural(wrong.length, "label")} of ${item.name} ${wrong.length === 1 ? "needs" : "need"} attention`}
            onClick={() => session.select([wrong[0]!.id])}
            className="grid size-6 place-items-center rounded-xs text-bad hover:bg-bad-soft pointer-coarse:size-11"
          >
            <TriangleAlert className="size-3.5" aria-hidden />
          </button>
        )}
        {canSay && (
          <Menu
            trigger={
              <button
                type="button"
                aria-label={`Say something about ${item.name}`}
                className={cn(HOVERED, "data-[state=open]:grid pointer-coarse:grid")}
              >
                <Ellipsis className="size-3.5" aria-hidden />
              </button>
            }
            items={remarks.offered.map((what) => ({
              label: REMARKS[what].say,
              keys: isActive && what === remarks.fitting(count) ? "n" : undefined,
              checked: said === what,
              onSelect: () => onSay(what),
            }))}
          />
        )}
        {/* What a label says keeps its place. Its own row can hide it. */}
        {!isNext && !(says && !isOff) && (count > 0 || isOff) && (
          <button
            type="button"
            aria-label={isOff ? `Show ${item.name}` : `Hide ${item.name}`}
            onClick={show}
            className={cn(HOVERED, isOff && "grid")}
          >
            {isOff ? (
              <EyeOff className="size-3.5" aria-hidden />
            ) : (
              <Eye className="size-3.5" aria-hidden />
            )}
          </button>
        )}
        {count > 0 && !listed && (
          <span className="num flex h-6 items-center px-2 text-caption text-ink-3 pointer-coarse:h-11 pointer-coarse:px-3">
            {count}
          </span>
        )}
        {count > 0 && listed && (
          <button
            type="button"
            aria-expanded={isOpen}
            aria-label={`${plural(count, "label")} of ${item.name}`}
            onClick={unfold}
            className="num flex h-6 items-center gap-0.5 rounded-xs pr-1 pl-1.5 text-caption text-ink-3 transition-colors hover:bg-pressed hover:text-ink pointer-coarse:h-11 pointer-coarse:px-3"
          >
            {!says && count}
            <ChevronRight
              aria-hidden
              className={cn("size-3 opacity-70 transition-[rotate]", isOpen && "rotate-90")}
            />
          </button>
        )}
      </span>
      {isOpen && labels.length > 0 && (
        <Labels owner={item} labels={labels} scroller={scroller} {...ofLabels} />
      )}
    </li>
  );
}

/** Buttons that show while somebody points at the row. */
const HOVERED =
  "hidden size-6 place-items-center rounded-xs bg-inherit text-ink-3 hover:text-ink focus-visible:grid group-focus-within/class:grid group-hover/class:grid pointer-coarse:size-11 pointer-coarse:group-hover/class:hidden";

/** The labels of one class. Selecting here selects in the work, and the other way round. */
function Labels({
  owner,
  labels,
  scroller,
  describe,
  instead,
  note,
  onPick,
  onOpen,
}: OfLabels & {
  owner: ObjectClass;
  labels: readonly Label[];
  scroller: RefObject<HTMLElement | null>;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const selected = useEditor((s) => s.selected);
  const hovered = useEditor((s) => s.hovered);
  const hidden = useEditor((s) => s.hidden);
  const unchecked = useEditor((s) => s.unchecked);
  const numbers = useNumbers();
  const problems = useProblems();
  const wrong = useMemo(() => new Set(problems.map((p) => p.annotation_id)), [problems]);
  const writtenAbout = useWritten();
  const height = useMedia("(pointer: coarse)") ? 44 : 28;
  const list = useRef<HTMLUListElement>(null);
  const anchor = useRef<string | null>(null);
  // Classes above it may be open as well, so where it begins is looked up every time.
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const top = list.current!.offsetTop;
    if (top !== margin) setMargin(top);
  });
  const written = useMemo(() => labels.map(writtenAbout), [labels, writtenAbout]);
  const virtual = useVirtualizer({
    count: labels.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => height + written[i]!.length * LINE,
    overscan: 10,
    scrollMargin: margin,
    getItemKey: (i) => labels[i]!.id,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: what is in a row makes it higher
  useEffect(() => virtual.measure(), [written, virtual, height]);
  const last = [...selected].at(-1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: when another label is selected
  useEffect(() => {
    const index = last ? labels.findIndex((l) => l.id === last) : -1;
    if (index >= 0) virtual.scrollToIndex(index, { align: "auto" });
  }, [last]);

  const pick = (id: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    if (event.shiftKey && anchor.current) {
      const at = (x: string) => labels.findIndex((l) => l.id === x);
      const [from, to] = [at(anchor.current), at(id)].sort((a, b) => a - b) as [number, number];
      return session.select(labels.slice(Math.max(0, from), to + 1).map((l) => l.id));
    }
    anchor.current = id;
    if (event.metaKey || event.ctrlKey) return session.select([id], "toggle");
    session.select([id]);
    onPick?.(labels.find((l) => l.id === id)!);
  };
  return (
    <ul
      ref={list}
      aria-label={`Labels of ${owner.name}`}
      className="relative mb-1"
      style={{ height: virtual.getTotalSize() }}
    >
      {virtual.getVirtualItems().map(({ index, key, start }) => {
        const label = labels[index]!;
        const off = hidden.has(label.id) || hidden.has(label.class_id);
        const isOn = selected.has(label.id);
        const number = numbers.get(label.id);
        const suggested = isSuggestion(label);
        const open = suggested || unchecked?.has(label.id);
        return (
          <li
            key={key}
            className="group absolute inset-x-0 top-0"
            style={{ transform: `translateY(${start - margin}px)` }}
            onPointerEnter={() => session.hover(label.id)}
          >
            <button
              type="button"
              aria-pressed={isOn}
              aria-label={`${owner.name} ${number}`}
              title={
                suggested
                  ? `Suggested by ${session.suggestedBy(label.id) ?? "a model"}${label.confidence == null ? "" : `, ${percent(label.confidence)} sure`}`
                  : undefined
              }
              onClick={(e) => pick(label.id, e)}
              onDoubleClick={() => onOpen?.(label)}
              className={cn(
                "flex h-7 w-full items-center gap-2 rounded-xs pr-2 pl-9 text-left text-caption text-ink-2 -outline-offset-2 pointer-coarse:h-11 pointer-fine:group-hover:pr-15",
                isOn && "pointer-coarse:pr-22",
                hovered === label.id && "bg-hover",
                isOn && "bg-accent-soft text-accent-ink",
                off && "opacity-45",
              )}
            >
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", open && "border-[1.5px]")}
                style={open ? { borderColor: owner.color } : { background: owner.color }}
              />
              <Says label={label} owner={owner} number={number} {...{ describe, instead }} />
              {wrong.has(label.id) && (
                <TriangleAlert
                  className="size-3.5 shrink-0 text-bad"
                  aria-label="Needs attention"
                />
              )}
              <span className="num shrink-0 text-ink-3 group-hover:invisible">{note?.(label)}</span>
            </button>
            {written[index]!.length > 0 && (
              <ul className="pr-2.5 pl-12 text-caption text-ink-3">
                {written[index]!.map(({ attribute, who, value }) => (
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
              className={cn(
                "absolute top-0.5 right-1 hidden group-focus-within:flex group-hover:flex pointer-coarse:top-0 pointer-coarse:right-0",
                isOn && "pointer-coarse:flex",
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
  );
}

/** What sets a label apart: its flags that are on, and its words or its number. */
function Says({
  label,
  owner,
  number,
  describe,
  instead,
}: {
  label: Label;
  owner: ObjectClass;
  number?: number;
  describe: OfLabels["describe"];
  instead: OfLabels["instead"];
}) {
  const on = (owner.attributes ?? []).filter(
    (a) => a.type === "boolean" && label.attributes[a.id] === true,
  );
  // A crowd is the first thing to know about a label.
  on.sort((a, b) => Number(CROWD.includes(b.id)) - Number(CROWD.includes(a.id)));
  const names = on.map((a) => a.name).join(", ");
  const says = describe?.(label) || instead?.(label) || (
    <>
      {owner.name} <span className="num">{number}</span>
    </>
  );
  return (
    <span title={names || undefined} className="min-w-0 flex-1 truncate">
      {says}
      {names && <span className="text-ink-3"> · {names}</span>}
    </span>
  );
}
