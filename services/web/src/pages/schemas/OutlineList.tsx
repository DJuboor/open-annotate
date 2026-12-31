/** The rows of the structure: choosing one or several, dragging them, and all of it with the keyboard. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowRight, Check, CornerDownRight, GripVertical } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { digitsOf, inTree } from "@/editor/panels/classList";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { Kbd, Swatch } from "@/ui";
import { ProblemMark, useDesigner, useRemove } from "./designer";
import { useDraft, useDraftState } from "./draft";
import { type Full, familyOf, indent, into, moveBefore, outdent, type Part, treeOf } from "./edits";
import { KINDS } from "./kinds";
import { TYPES } from "./questions";

interface Row {
  id: string;
  kind: "entry" | "group";
  depth: number;
  text: string;
}

/** Rows of a list in the order annotators see them. Groups of questions get a heading. */
function rowsOf(schema: Full, part: Part): Row[] {
  if (part === "classes") {
    return treeOf(schema.classes).map(({ item, depth }) => ({
      id: item.id,
      kind: "entry",
      depth,
      text: item.name,
    }));
  }
  if (part === "relations") {
    return schema.relations.map((r) => ({ id: r.id, kind: "entry", depth: 0, text: r.name }));
  }
  return schema.questions.flatMap((q, i): Row[] => {
    const row: Row = { id: q.id, kind: "entry", depth: q.group ? 1 : 0, text: q.title };
    const first = q.group && q.group !== schema.questions[i - 1]?.group;
    return first ? [{ id: q.group!, kind: "group", depth: 0, text: q.group! }, row] : [row];
  });
}

/** Where a dragged row would go: before the row at this place, or into it. */
interface Drag {
  ids: ReadonlySet<string>;
  at: number;
  into: boolean;
}

export function List({
  part,
  name,
  query,
  scroller,
  row: ROW,
  margin,
  choosing,
}: {
  part: Part;
  name: string;
  query: string;
  /** What scrolls. All lists are in the same one. */
  scroller: RefObject<HTMLDivElement | null>;
  /** The height of a row. */
  row: number;
  /** What covers the edges of the scroller. */
  margin: number;
  /** Each tap adds a row or takes it away. */
  choosing: boolean;
}) {
  const draft = useDraft();
  const { open, show } = useDesigner();
  const remove = useRemove();
  const schema = useDraftState((s) => s.schema);
  const problems = useDraftState((s) => s.problems);
  const all = useMemo(() => rowsOf(schema, part), [schema, part]);
  const rows = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return all;
    return all.filter((r) => words.every((w) => r.text.toLowerCase().includes(w)));
  }, [all, query]);
  const wrong = useMemo(() => {
    const things = schema[part] as { id: string }[];
    const found = new Map<string, string>();
    for (const { path, message } of problems) {
      const [where, index] = path.split(".");
      const id = where === part ? things[Number(index)]?.id : undefined;
      if (id && !found.has(id)) found.set(id, message);
    }
    return found;
  }, [problems, schema, part]);
  const keys = useMemo(() => digitsOf(inTree(schema.classes)), [schema.classes]);

  const list = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  // What stands above it grows and shrinks.
  useLayoutEffect(() => setOffset(list.current?.offsetTop ?? 0));
  const anchor = useRef<string | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const press = useRef<{ id: string; y: number } | null>(null);
  const dragged = useRef(false); // the click that ends a drag chooses nothing
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 10,
    scrollMargin: offset,
    scrollPaddingStart: margin * 3 + 8,
    scrollPaddingEnd: margin * 3 + 8,
    getItemKey: (i) => `${rows[i]!.kind} ${rows[i]!.id}`,
  });
  const isOpen = (row: Row) =>
    row.kind === "group"
      ? open?.part === "group" && open.id === row.id
      : open?.part === part && open.ids.has(row.id);
  const at = rows.findIndex((r) => r.id === open?.id && isOpen(r));
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when something else is opened
  useEffect(() => {
    if (at >= 0) virtual.scrollToIndex(at);
  }, [open?.id, at]);

  const chosen = (): ReadonlySet<string> =>
    open && open.part === part ? open.ids : new Set<string>();
  const pick = (row: Row, mode: "one" | "add" | "range") => {
    if (row.kind === "group") return show("group", row.id);
    if (mode === "add") {
      const ids = new Set(chosen());
      if (ids.has(row.id) && ids.size > 1) ids.delete(row.id);
      else ids.add(row.id);
      anchor.current = row.id;
      return show(part, ids.has(row.id) ? row.id : [...ids].at(-1)!, ids);
    }
    if (mode === "range") {
      const from = rows.findIndex((r) => r.id === (anchor.current ?? open?.id));
      const to = rows.indexOf(row);
      const some = rows
        .slice(Math.min(from < 0 ? to : from, to), Math.max(from, to) + 1)
        .filter((r) => r.kind === "entry");
      return show(
        part,
        row.id,
        some.map((r) => r.id),
      );
    }
    anchor.current = row.id;
    show(part, row.id);
  };

  /** Puts entries before a row. They join what the row belongs to: its parent or its group. */
  const drop = (ids: ReadonlySet<string>, index: number, inside = false) => {
    const target = rows[index];
    draft.change((s) => {
      if (inside && target) return into(s, part, ids, target.id);
      if (part === "relations") {
        return { ...s, relations: moveBefore(s.relations, ids, target?.id ?? null) };
      }
      if (part === "questions") {
        const first = target?.kind === "group" ? rows[index + 1] : target;
        const neighbor = target?.kind === "group" || !target ? rows[index - 1] : target;
        const group = s.questions.find((q) => q.id === neighbor?.id)?.group ?? null;
        const moved = s.questions.map((q) => (ids.has(q.id) ? { ...q, group } : q));
        return { ...s, questions: moveBefore(moved, ids, first?.id ?? null) };
      }
      if (target && familyOf(s.classes, ids).has(target.id)) return s;
      const parent = s.classes.find((c) => c.id === target?.id)?.parent ?? null;
      const moved = s.classes.map((c) =>
        ids.has(c.id) && !(c.parent && ids.has(c.parent)) ? { ...c, parent } : c,
      );
      return { ...s, classes: moveBefore(moved, ids, target?.id ?? null) };
    });
  };

  /** One place up or down, next to its siblings. */
  const nudge = (by: 1 | -1) => {
    const ids = chosen();
    if (!ids.size || query) return;
    const depth = Math.min(...rows.filter((r) => ids.has(r.id)).map((r) => r.depth));
    const inside = part === "classes" ? familyOf(schema.classes, ids) : ids;
    const mine = rows.flatMap((r, i) => (inside.has(r.id) && r.kind === "entry" ? [i] : []));
    if (by < 0) {
      for (let i = mine[0]! - 1; i >= 0; i--) {
        if (rows[i]!.depth < depth && part === "classes") return;
        if (rows[i]!.depth <= depth || part !== "classes") return drop(ids, i);
      }
      return;
    }
    let i = mine.at(-1)! + 1;
    if (i >= rows.length || (part === "classes" && rows[i]!.depth < depth)) return;
    if (part !== "classes") return drop(ids, i + 1);
    // Behind the next sibling and everything below it.
    for (i += 1; i < rows.length && rows[i]!.depth > depth; ) i++;
    if (rows[i] && rows[i]!.depth === depth) return drop(ids, i);
    // There is no sibling behind that one: last of all is also last below its parent.
    draft.change((s) => ({ ...s, classes: moveBefore(s.classes, ids, null) }));
  };

  /** Goes on to the list above or below. */
  const leave = (step: 1 | -1) => {
    const lists = [...scroller.current!.querySelectorAll<HTMLElement>("[role=listbox]")];
    const next = lists[lists.indexOf(list.current!) + step];
    next?.focus({ preventScroll: true });
    next?.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: step > 0 ? "Home" : "End", bubbles: true }),
    );
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key] as 1 | -1 | undefined;
    const run = (act: () => void) => {
      e.preventDefault();
      act();
    };
    if (step && e.altKey) return run(() => nudge(step));
    if (e.altKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      const change = e.key === "ArrowRight" ? indent : outdent;
      return run(() => draft.change((s) => change(s, part, chosen())));
    }
    if (step) {
      return run(() => {
        if (!e.shiftKey && (at + step >= rows.length || (at === 0 && step < 0))) return leave(step);
        const row = rows[Math.max(0, at + step)];
        if (row) pick(row, e.shiftKey ? "range" : "one");
      });
    }
    if (e.key === "Home" && rows[0]) return run(() => pick(rows[0]!, "one"));
    if (e.key === "End" && rows.length) return run(() => pick(rows.at(-1)!, "one"));
    if (e.key === "Delete" || e.key === "Backspace") return run(() => remove(part, chosen()));
    if (e.key === "Enter") {
      return run(() => document.querySelector<HTMLElement>("[data-name]")?.focus());
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "a") {
      const entries = rows.filter((r) => r.kind === "entry");
      if (entries.length)
        return run(() =>
          show(
            part,
            entries[0]!.id,
            entries.map((r) => r.id),
          ),
        );
    }
  };

  /** The upper and lower part of a row are next to it, its middle is inside of it. */
  const placeAt = (clientY: number): Omit<Drag, "ids"> => {
    const y = (clientY - list.current!.getBoundingClientRect().top) / ROW;
    const under = rows[Math.floor(y)];
    const holds = part === "classes" || under?.kind === "group";
    if (under && holds && Math.abs((y % 1) - 0.5) < 0.22) return { at: Math.floor(y), into: true };
    return { at: Math.max(0, Math.min(rows.length, Math.round(y))), into: false };
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (!press.current || draft.readOnly || query) return;
    if (!drag && Math.abs(e.clientY - press.current.y) < 5) return;
    if (!drag) e.currentTarget.setPointerCapture(e.pointerId);
    dragged.current = true;
    const { top, bottom } = scroller.current!.getBoundingClientRect();
    if (e.clientY < top + margin + 24) scroller.current!.scrollTop -= 12;
    if (e.clientY > bottom - margin - 24) scroller.current!.scrollTop += 12;
    const ids =
      drag?.ids ?? (chosen().has(press.current.id) ? chosen() : new Set([press.current.id]));
    setDrag({ ids, ...placeAt(e.clientY) });
  };

  return (
    <div
      ref={list}
      role="listbox"
      data-in-page
      tabIndex={0}
      aria-label={name}
      aria-multiselectable
      aria-activedescendant={at >= 0 ? `${part}-${at}` : undefined}
      onKeyDown={onKeyDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => {
        if (drag) drop(drag.ids, drag.at, drag.into);
        press.current = null;
        setDrag(null);
      }}
      onPointerCancel={() => {
        press.current = null;
        setDrag(null);
      }}
      className="group/list relative outline-none"
      style={{ height: virtual.getTotalSize() }}
    >
      {virtual.getVirtualItems().map(({ index, key, start }) => {
        const row = rows[index]!;
        const on = isOpen(row);
        const grab = (e: ReactPointerEvent) => {
          if (e.button === 0 && row.kind === "entry") press.current = { id: row.id, y: e.clientY };
        };
        return (
          <div
            key={key}
            id={`${part}-${index}`}
            role="option"
            title={row.text}
            tabIndex={-1}
            aria-selected={on}
            // A finger scrolls the list. It drags with the handle.
            onPointerDown={(e) => {
              dragged.current = false;
              if (e.pointerType !== "touch") grab(e);
            }}
            onClick={(e) => {
              if (dragged.current) return;
              list.current?.focus({ preventScroll: true });
              if (choosing && row.kind === "group") return;
              const add = e.metaKey || e.ctrlKey || choosing;
              pick(row, e.shiftKey ? "range" : add ? "add" : "one");
            }}
            onKeyDown={() => {}}
            style={{
              transform: `translateY(${start - offset}px)`,
              height: ROW,
              paddingLeft: 8 + row.depth * 16,
            }}
            className={cn(
              "absolute inset-x-0 top-0 flex cursor-pointer select-none items-center gap-2.5 rounded-sm pr-2 text-small",
              on
                ? "bg-accent-soft text-accent-ink group-focus-visible/list:outline-2 group-focus-visible/list:outline-accent"
                : "hover:bg-hover",
              drag?.ids.has(row.id) && "opacity-40",
              drag?.into && rows[drag.at] === row && "outline-2 outline-accent",
              row.kind === "group" && "font-[620]",
            )}
          >
            {choosing && row.kind === "entry" && (
              <span
                className={cn(
                  "grid size-5 shrink-0 place-items-center rounded-xs border border-line-2",
                  on && "border-accent bg-accent text-on-accent",
                )}
              >
                {on && <Check className="size-3.5" strokeWidth={3} aria-hidden />}
              </span>
            )}
            <RowContent row={row} part={part} schema={schema} digit={keys.get(row.id)} />
            {wrong.has(row.id) && row.kind === "entry" && (
              <ProblemMark message={wrong.get(row.id)!} />
            )}
            {row.kind === "entry" && !draft.readOnly && !query && !choosing && (
              <span
                aria-hidden
                onPointerDown={grab}
                className="-mr-2 grid h-full w-10 shrink-0 touch-none place-items-center text-ink-4 pointer-fine:hidden"
              >
                <GripVertical className="size-4.5" />
              </span>
            )}
          </div>
        );
      })}
      {drag && !drag.into && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-accent"
          style={{ top: drag.at * ROW - 1, left: 8 + (rows[drag.at]?.depth ?? 0) * 16 }}
        />
      )}
      {!rows.length && (
        <p className="px-2 py-1 text-ink-3 text-small">
          No {part} for “{query}”
        </p>
      )}
    </div>
  );
}

function RowContent({
  row,
  part,
  schema,
  digit,
}: {
  row: Row;
  part: Part;
  schema: Full;
  digit?: string;
}) {
  if (row.kind === "group") {
    const some = schema.questions.filter((q) => q.group === row.id);
    const best = some.reduce((sum, q) => sum + Math.max(q.weight ?? 0, 0), 0);
    return (
      <>
        <span className="min-w-0 flex-1 truncate">{row.text}</span>
        {best > 0 && (
          <span className="num font-normal text-caption text-ink-3">{count(best)} points</span>
        )}
      </>
    );
  }
  const name = row.text.trim() || "Without a name";
  if (part === "classes") {
    const item = schema.classes.find((c) => c.id === row.id);
    if (!item) return null;
    const isHeading = !item.kinds.length;
    return (
      <>
        {!isHeading && <Swatch color={item.color} className="size-3" />}
        <span className={cn("min-w-0 flex-1 truncate", isHeading && "font-[620]")}>{name}</span>
        <span className="flex shrink-0 gap-1 text-ink-4">
          {item.kinds.slice(0, 3).map((kind) => {
            const known = KINDS[kind];
            return (
              known && (
                <known.icon key={kind} className="size-3.5" aria-label={known.name} role="img" />
              )
            );
          })}
        </span>
        {digit !== undefined && (
          <span className="pointer-coarse:hidden">
            <Kbd keys={digit} />
          </span>
        )}
      </>
    );
  }
  if (part === "relations") {
    return (
      <>
        <ArrowRight className="size-3.5 shrink-0 text-ink-3" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{name}</span>
      </>
    );
  }
  const question = schema.questions.find((q) => q.id === row.id);
  if (!question) return null;
  const Icon = TYPES[question.type].icon;
  return (
    <>
      {question.show_if && (
        <CornerDownRight className="-mr-1 size-3 shrink-0 text-ink-4" aria-hidden />
      )}
      <Icon className="size-3.5 shrink-0 text-ink-3" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {question.weight != null && (
        <span className="num text-caption text-ink-3">
          {question.weight > 0 ? `+${question.weight}` : String(question.weight).replace("-", "−")}
        </span>
      )}
    </>
  );
}
