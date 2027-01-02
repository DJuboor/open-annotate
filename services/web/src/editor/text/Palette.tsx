/**
 * The classes right at the words somebody selected. In a chat, which has no bar below it, also what
 * else can be done with a label.
 */
import { Check, Trash2 } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { IconButton } from "@/ui";
import { useEditor, useSession } from "../context";
import { Divider } from "../Frame";
import { ClassChip, Digit, FindClass } from "../panels/ClassChips";
import { useClassRows, useClassTree } from "../panels/classList";
import { LinkButton, SameButton } from "../panels/Relations";
import { isSuggestion } from "../types";
import { markingOf, type Span } from "./marking";
import type { Passage, Range } from "./passage";
import { measure } from "./pieces";

const MOST = 10; // classes; beyond that there is a way to find the others
const EDGE = 12; // pixels between it and the edge of the page
const AWAY = 64; // pixels the mouse goes from the words before the classes make room

export function Palette({
  root,
  passage,
  range,
  label,
  hasBar,
  version,
}: {
  root: RefObject<HTMLElement | null>;
  passage: Passage;
  /** The words it belongs to. */
  range: Range;
  /** The label on them, if there is one already. */
  label?: Span;
  /** A bar below the work has everything else about a label. */
  hasBar: boolean;
  version: number;
}) {
  const session = useSession();
  const box = useRef<HTMLDivElement>(null);
  const active = useEditor((s) => s.activeClass);
  const { rows, groups, all } = useSpanClasses();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const [finding, setFinding] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: version says that lines moved, rows and groups change its size
  useLayoutEffect(() => {
    const host = root.current;
    const index = passage.blockAt(range.start);
    const block = host?.querySelector<HTMLElement>(`[data-block="${index}"]`);
    if (!host || !block || !box.current) return setAt(null);
    const rects = measure(block, range);
    const [first, last] = [rects[0], rects.at(-1)];
    if (!first || !last) return setAt(null);
    const [area, around] = [block.getBoundingClientRect(), host.getBoundingClientRect()];
    const top = area.top - around.top;
    const { offsetWidth: w, offsetHeight: h } = box.current;
    // Above the words, where people have read already; below them at the top of the page.
    const page = (host.closest("[data-page]") ?? host).getBoundingClientRect();
    const above = first.y - h - 18;
    const fits = area.top + above > page.top + 4;
    setAt({
      x: Math.max(
        page.left - around.left + EDGE,
        Math.min(first.x - 8, page.right - around.left - EDGE - w),
      ),
      y: top + (fits ? above : last.y + last.h + 12),
    });
  }, [root, passage, range.start, range.end, version, rows, groups]);

  // Going on to other words, nobody wants to select what lies under it.
  const placed = at !== null;
  useEffect(() => {
    if (!placed || finding) return;
    const move = (event: PointerEvent) => {
      const near = [box.current, ...(root.current?.querySelectorAll("[data-handle]") ?? [])]
        .flatMap((e) => (e ? [e.getBoundingClientRect()] : []))
        .reduce(
          (all, r) => ({
            left: Math.min(all.left, r.left),
            top: Math.min(all.top, r.top),
            right: Math.max(all.right, r.right),
            bottom: Math.max(all.bottom, r.bottom),
          }),
          { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
      const { clientX: x, clientY: y, buttons, pointerType } = event;
      const away = Math.max(near.left - x, x - near.right, near.top - y, y - near.bottom);
      if (pointerType === "mouse" && !buttons && away > AWAY)
        markingOf(session).setState({ near: null });
    };
    window.addEventListener("pointermove", move);
    return () => window.removeEventListener("pointermove", move);
  }, [session, root, placed, finding]);

  // Once these words have their class, it goes: the next ones may lie below it.
  const close = () => markingOf(session).setState({ near: null });
  const pick = (id: string) => {
    session.pickClass(id);
    close();
  };
  const words = `${range.start} ${range.end}`;
  const seen = useRef({ words, id: label?.id, of: label?.class_id });
  useEffect(() => {
    const { id, of, words: before } = seen.current;
    seen.current = { words, id: label?.id, of: label?.class_id };
    // A key chose it: the same words, with another class or with their first one.
    if (before === words && (!id || id === label?.id) && label && of !== label.class_id) close();
  });
  const isOpen = !hasBar && label && isSuggestion(label);
  const more = all.length - rows.length;
  const find = more > 0 && (
    <FindClass classes={all} more={more} onOpenChange={setFinding} onPick={pick} />
  );
  const acts = !hasBar && label && (
    <>
      <SameButton size="xs" />
      <LinkButton size="xs" />
      <IconButton
        icon={Trash2}
        label="Delete"
        keys="delete"
        size="xs"
        onClick={() => session.remove([label.id])}
      />
    </>
  );
  return (
    <div
      ref={box}
      role="toolbar"
      aria-label="Class of these words"
      data-palette
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        "absolute z-30 w-max max-w-[min(54rem,90vw)] animate-fade cursor-default select-none rounded-md bg-raised p-1.5 leading-normal shadow-pop",
        !at && "invisible",
      )}
      style={{ left: at?.x ?? 0, top: at?.y ?? 0 }}
    >
      {groups.length > 0 && (
        <div className="mb-1 flex items-center border-b pb-1 text-caption">
          {groups.map(({ item, group }) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={group?.open}
              onClick={() => session.openGroup(item.id)}
              className={cn(
                "h-7 whitespace-nowrap rounded-sm px-2 font-[540] text-ink-2 transition-colors hover:bg-hover",
                group?.open && "text-ink",
              )}
            >
              {item.name}
              <Digit>{group?.keys?.replace("shift+", "⇧")}</Digit>
            </button>
          ))}
          <span className="flex-1" />
          {find}
          {acts}
        </div>
      )}
      <div className="flex items-start gap-0.5">
        {isOpen && (
          <>
            <IconButton
              icon={Check}
              label="This is right"
              keys="enter"
              size="xs"
              onClick={() => session.confirm([label.id])}
            />
            <Divider vertical />
          </>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-0.5">
          {rows.map(({ item, digit, isNext }) => (
            <ClassChip
              key={item.id}
              item={item}
              isNext={isNext}
              pressed={(label?.class_id ?? active) === item.id}
              onClick={() => pick(item.id)}
              className="h-8 gap-1.5 rounded-sm bg-transparent px-2 ring-0 hover:bg-hover aria-pressed:bg-accent-soft pointer-coarse:h-11"
            >
              <Digit>{digit}</Digit>
            </ClassChip>
          ))}
        </div>
        {!groups.length && (
          <>
            {find}
            {acts && <Divider vertical />}
            {acts}
          </>
        )}
      </div>
    </div>
  );
}

/** The classes for words: with groups those of the open one, or else the first ones of the list. */
function useSpanClasses() {
  const tree = useClassTree();
  const all = useClassRows();
  return useMemo(() => {
    const spans = tree.map((t) => t.item).filter((c) => c.kinds.includes("span"));
    const used = new Map(all.map((r) => [r.item.id, r.count]));
    return {
      rows: all.filter((r) => r.item.kinds.includes("span")).slice(0, MOST),
      groups: all.filter((r) => r.group?.keys),
      // Those that are used here are the likeliest to come again.
      all: spans.sort((a, b) => (used.get(b.id) ?? 0) - (used.get(a.id) ?? 0)),
    };
  }, [tree, all]);
}
