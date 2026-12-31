/**
 * Choosing the class for new labels. Digits choose the first ten that show, Shift and a digit
 * opens a group, and "c" finds one by its name or by what it means.
 */
import { ChevronDown, Ellipsis, Eye, EyeOff, Plus } from "lucide-react";
import { Fragment, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import type { Remark } from "@/lib/labels";
import { bringIntoSight } from "@/lib/scroll";
import { useShortcuts } from "@/lib/shortcuts";
import { AlsoCalled, Kbd, Menu, SearchInput, Swatch, search } from "@/ui";
import { useEditor, useSession } from "../context";
import { type ClassRow, DIGITS, useClassRows, useClassTree, useKeptDigits } from "./classList";
import { useLikelyChosen } from "./likely";
import { REMARKS, type Remarks, useRemarks } from "./remarks";
import { PanelSection } from "./Section";

const SHOWN = 200; // rows; nobody scrolls through more, and they would slow down every change

export function Classes({
  digits: isTheirs = true,
}: {
  /** Off while digits mean something else, such as answers. */
  digits?: boolean;
}) {
  const session = useSession();
  const tree = useClassTree();
  const rows = useClassRows();
  const remarks = useRemarks();
  const readOnly = useEditor((s) => s.readOnly);
  const active = useEditor((s) => (s.readOnly ? null : s.activeClass));
  const digits = !useEditor((s) => s.answering) && isTheirs;
  useLikelyChosen();
  useKeptDigits(rows);
  const [finding, setFinding] = useState(false);
  const [words, setWords] = useState("");
  const [at, setAt] = useState(0);
  const field = useRef<HTMLDivElement>(null);
  const markable = useMemo(() => tree.filter((t) => t.item.kinds.length), [tree]);
  const wanted = words.trim();
  const shown = useMemo((): ClassRow[] => {
    if (!wanted) return rows;
    const known = new Map(rows.map((r) => [r.item.id, r]));
    return search(
      markable.map(({ item }) => ({ item, text: item.name, hint: item.description ?? "" })),
      wanted,
    ).map(({ item }) => ({ item, depth: 0, count: known.get(item.id)?.count ?? 0 }));
  }, [rows, markable, wanted]);
  const about = !wanted && markable.find((t) => t.item.id === active)?.item.description;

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
    const items = list.current!.querySelectorAll("li:not([data-caption])");
    for (const at of [after < 0 ? items.length - 1 : after - 1, from]) bringIntoSight(items[at]!);
  }, [opened]);

  const firstOther = shown.findIndex((r) => !r.isLikely);
  const current = rows.find((r) => r.item.id === active);
  useShortcuts(
    [
      {
        keys: "n",
        label: "Not in the picture, or not every one is marked",
        group: "Classes",
        run: () => current && say(current),
      },
    ],
    !readOnly && remarks.offered.length > 0,
  );

  if (!markable.length) return null;
  return (
    // Its parts stand in the panel by themselves, so that only the list gives way to what is below.
    <PanelSection title="Classes" className="contents max-md:flex [&>:last-child]:border-b">
      {(markable.length > DIGITS || finding) && (
        <div ref={field} className="group/find shrink-0 px-2.5 pb-1.5">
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
              <Kbd keys="enter" /> labels it, <Kbd keys="shift+enter" /> says it is not here
            </p>
          )}
        </div>
      )}
      {shown.length === 0 && <p className="px-4 pb-3 text-caption text-ink-3">No such class.</p>}
      <ul
        ref={list}
        style={{ minHeight: `min(${shown.length * 2.125 + 0.625}rem, 24rem, 40vh)` }}
        className="shrink-1000 overflow-y-auto px-2 pb-2.5 max-md:shrink-0"
      >
        {shown.slice(0, SHOWN).map((row, i) => (
          <Fragment key={row.item.id}>
            {firstOther > 0 && (i === 0 || i === firstOther) && (
              <li data-caption className="px-2.5 pt-2.5 pb-1 text-caption text-ink-3 first:pt-1">
                {i ? "All others" : "Perhaps here"}
              </li>
            )}
            {row.group ? (
              <Heading row={row} group={row.group} />
            ) : (
              <Row
                row={row}
                digits={digits && !readOnly}
                marked={!!wanted && i === at}
                onPick={pick}
                wanted={wanted}
                remarks={remarks}
                onSay={(what) => say(row, what)}
              />
            )}
          </Fragment>
        ))}
        {shown.length > SHOWN && (
          <li className="px-2.5 py-2 text-caption text-ink-3">
            {plural(shown.length - SHOWN, "more class", "more classes")}. Find one by its name.
          </li>
        )}
      </ul>
      {about && (
        <div className="shrink-0 border-t px-4 py-2.5">
          <p title={about} className="line-clamp-3 text-caption text-ink-2">
            {about}
          </p>
        </div>
      )}
    </PanelSection>
  );
}

function Heading({ row, group }: { row: ClassRow; group: NonNullable<ClassRow["group"]> }) {
  const session = useSession();
  const folds = !!group.keys || !group.open;
  return (
    <li>
      <button
        type="button"
        disabled={!folds}
        aria-expanded={folds ? group.open : undefined}
        title={row.item.description ?? undefined}
        onClick={() => session.openGroup(group.open ? "" : row.item.id)}
        style={{ paddingLeft: 10 + row.depth * 14 }}
        className="flex h-8.5 w-full items-center gap-2 rounded-sm pr-2 text-left font-[560] text-ink-2 text-small transition-colors enabled:hover:bg-hover pointer-coarse:h-11"
      >
        {folds && (
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-ink-3 transition-[rotate]",
              !group.open && "-rotate-90",
            )}
          />
        )}
        <span className="min-w-0 flex-1 truncate">{row.item.name}</span>
        {!group.open && row.count > 0 && (
          <span className="num font-[480] text-caption text-ink-3">{row.count}</span>
        )}
        {group.keys && (
          <span className="pointer-coarse:hidden">
            <Kbd keys={group.keys} />
          </span>
        )}
      </button>
    </li>
  );
}

function Row({
  row: { item, depth, digit, count, isNext },
  digits,
  marked,
  wanted,
  remarks,
  onSay,
  onPick,
}: {
  row: ClassRow;
  digits: boolean;
  remarks: Remarks;
  onSay: (what: Remark) => void;
  /** The one that Enter chooses. */
  marked: boolean;
  /** What somebody types. What a class means is below its name then, where it may be found. */
  wanted: string;
  onPick: (id: string) => void;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const active = useEditor((s) => !s.readOnly && s.activeClass === item.id);
  const off = useEditor((s) => s.hidden.has(item.id));
  const said = remarks.of(item.id);
  const canSay = remarks.offered.length > 0 && !readOnly;
  const place = useRef<HTMLLIElement>(null);
  const isChosen = active && !wanted;
  const wasChosen = useRef(isChosen);
  useEffect(() => {
    // Also what was just chosen by name or key, because the other classes are above it again.
    if (marked || (isChosen && !wasChosen.current)) bringIntoSight(place.current!);
    wasChosen.current = isChosen;
  }, [marked, isChosen]);
  return (
    <li ref={place} className="group relative">
      <button
        type="button"
        title={item.description ?? undefined}
        aria-pressed={active}
        disabled={readOnly}
        onClick={() => onPick(item.id)}
        style={{ paddingLeft: 10 + depth * 14 }}
        className={cn(
          "flex min-h-8.5 w-full items-center gap-2.5 rounded-sm -outline-offset-2 pr-2 text-left font-[520] transition-colors enabled:hover:bg-hover pointer-coarse:min-h-11 pointer-coarse:pr-12",
          canSay && "pointer-coarse:pr-23",
          active && "bg-accent-soft text-accent-ink enabled:hover:bg-accent-soft",
          marked && "bg-hover",
        )}
      >
        {isNext ? (
          <Plus aria-hidden className="-mx-0.5 size-3.5 shrink-0 text-ink-3" />
        ) : (
          <Swatch color={item.color} className={cn((off || said === "absent") && "opacity-30")} />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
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
        {said && (
          <span className="shrink-0 rounded-xs bg-pressed px-1.5 py-0.5 font-[520] text-ink-2 text-micro">
            {REMARKS[said].short}
          </span>
        )}
        {count > 0 && <span className="num font-[480] text-caption text-ink-3">{count}</span>}
        <span className="w-5 text-right pointer-coarse:hidden">
          {digit && digits && <Kbd keys={digit} />}
        </span>
      </button>
      {canSay && (
        <Menu
          trigger={
            <button
              type="button"
              aria-label={`Say something about ${item.name}`}
              className="absolute top-1.25 right-7.5 grid size-6 place-items-center rounded-xs text-ink-3 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:top-0 pointer-coarse:right-11 pointer-coarse:size-11 pointer-fine:bg-surface pointer-fine:opacity-0"
            >
              <Ellipsis className="size-4 pointer-fine:size-3.5" aria-hidden />
            </button>
          }
          items={remarks.offered.map((what) => ({
            label: REMARKS[what].say,
            keys: active && what === remarks.fitting(count) ? "n" : undefined,
            checked: said === what,
            onSelect: () => onSay(what),
          }))}
        />
      )}
      {!isNext && (
        <button
          type="button"
          aria-label={off ? `Show ${item.name}` : `Hide ${item.name}`}
          onClick={() => session.toggleHidden(item.id)}
          className={cn(
            "absolute top-1.25 right-1.5 grid size-6 place-items-center rounded-xs text-ink-3 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:top-0 pointer-coarse:right-0 pointer-coarse:size-11 pointer-fine:bg-surface",
            !off && "pointer-fine:opacity-0",
          )}
        >
          {off ? (
            <EyeOff className="size-4 pointer-fine:size-3.5" aria-hidden />
          ) : (
            <Eye className="size-4 pointer-fine:size-3.5" aria-hidden />
          )}
        </button>
      )}
    </li>
  );
}
