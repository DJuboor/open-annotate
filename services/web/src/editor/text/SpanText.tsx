/**
 * A text in which people label words. Selecting words labels them with the active class; a click
 * selects a label, or puts the cursor on a word that waits for its class.
 */
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { useEditor, useSession } from "../context";
import { useSmall } from "../Frame";
import type { EditorSession } from "../session";
import { Arrows } from "./Arrows";
import { Block, type Painted } from "./Block";
import { Handles } from "./Handles";
import { useTextKeys } from "./keys";
import {
  activeClass,
  mark,
  markingOf,
  markMention,
  setCursor,
  useMarking,
  useTextSize,
} from "./marking";
import { useFinds, useMarks } from "./marks";
import { Palette } from "./Palette";
import type { Passage, Range } from "./passage";
import { measure, placeAt, placeOf } from "./pieces";
import { edgeScroll, missing, scrollerOf, toMiddle } from "./scrolling";

const MANY = 8; // blocks; from here on only what is on screen is in the page
const LEADING = 22; // room between two lines, for underlines and names
const LINKED = 8; // more of it, for the lines between labels
const HOLD = 320; // ms a finger rests on a word before it begins to mark

export function SpanText({
  passage,
  target,
  className,
}: {
  passage: Passage;
  /**
   * The part of a chat the text is, such as "messages/2". A chat is read first and then marked, so
   * its lines are as close as usual, and a label says its name when somebody points at it.
   */
  target?: string;
  className?: string;
}) {
  const session = useSession();
  const part = target ?? "";
  const roomy = target === undefined;
  const { text } = passage;
  const root = useRef<HTMLDivElement>(null);
  const size = useTextSize((s) => s.size);
  const canLabel = useEditor(
    (s) => s.workspace.label_schema.classes?.some((c) => c.kinds.includes("span")) ?? false,
  );
  const color = useEditor(() => activeClass(session)?.color);
  const hasRelations = useEditor(
    (s) => !!s.workspace.label_schema.relations?.some((r) => r.means !== "same"),
  );
  const comparing = useEditor((s) => s.comparing !== null);
  const linking = useEditor((s) => s.linkMode !== null);
  const blocks = passage.blocks.length - 1;
  const long = blocks > MANY;
  const small = useSmall();
  const between = canLabel ? LEADING + (hasRelations ? LINKED : 0) : size * 0.5;
  const line = Math.round(roomy ? size * 1.2 + between : size * 1.65);

  // --- Where lines break, and what is on screen --------------------------------------------

  const [width, setWidth] = useState(0);
  const [fonts, setFonts] = useState(0);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [above, setAbove] = useState(0);
  const layout = `${width} ${size} ${fonts}`;
  useLayoutEffect(() => {
    const element = root.current!;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    // Those of formulas load with the first one.
    const load = () => setFonts((n) => n + 1);
    document.fonts?.addEventListener("loadingdone", load);
    setScroller(scrollerOf(element));
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", load);
    };
  }, []);
  useLayoutEffect(() => {
    if (!long || !scroller) return;
    const top = root.current!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    setAbove(Math.round(top + scroller.scrollTop));
  });

  const pinned = useRef<number | null>(null);
  const perLine = Math.max(20, width / (size * 0.48));
  const virtual = useVirtualizer({
    count: blocks,
    enabled: long,
    getScrollElement: () => scroller,
    estimateSize: (i) => {
      const lines = text.slice(passage.blocks[i], passage.blocks[i + 1]).split("\n");
      if (lines.length > 1 && !lines.at(-1)) lines.pop();
      return line * lines.reduce((sum, l) => sum + Math.max(1, Math.ceil(l.length / perLine)), 0);
    },
    scrollMargin: above,
    overscan: 1,
    // The block where a selection began stays, or the browser would forget the selection.
    rangeExtractor: (range) => {
      const shown = defaultRangeExtractor(range);
      const pin = pinned.current;
      return pin === null || shown.includes(pin) ? shown : [...shown, pin].sort((a, b) => a - b);
    },
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: other line breaks, other heights
  useLayoutEffect(() => virtual.measure(), [virtual, layout]);

  const elementOf = useCallback(
    (block: number) => root.current?.querySelector<HTMLElement>(`[data-block="${block}"]`) ?? null,
    [],
  );
  const reveal = useCallback(
    (unit: number, isLed = false, tries = 0) => {
      const index = passage.blockAt(unit);
      const block = elementOf(index);
      if (!block) {
        if (!long || tries >= 8) return;
        virtual.scrollToIndex(index, { align: "center" });
        requestAnimationFrame(() => reveal(unit, isLed, tries + 1));
        return;
      }
      // Looked up here, because a review leads to its first word as soon as the text is there.
      const pane = scrollerOf(block);
      if (!pane) return;
      const [rect] = measure(block, { start: unit, end: unit + 1 });
      const view = pane.getBoundingClientRect();
      const top = block.getBoundingClientRect().top + (rect?.y ?? 0) - view.top;
      const way = isLed ? toMiddle : missing;
      pane.scrollBy({ top: way(top, top + line, pane.clientHeight) });
    },
    [passage, elementOf, long, virtual, line],
  );
  useEffect(() => {
    const { texts } = markingOf(session).getState();
    const mounted = { element: root.current!, passage, reveal };
    markingOf(session).setState({ texts: new Map(texts).set(part, mounted) });
    return () => {
      const texts = new Map(markingOf(session).getState().texts);
      if (texts.get(part) === mounted) texts.delete(part);
      markingOf(session).setState({ texts });
    };
  }, [session, part, passage, reveal]);

  // --- What is drawn -----------------------------------------------------------------------

  const marks = useMarks(passage, part);
  const finds = useFinds(passage, part);
  const cursor = useMarking((s) => (s.cursor?.part === part ? s.cursor : null));
  const near = useMarking((s) => s.near);
  const [dragging, setDragging] = useState(false);
  const painted = useRef(new Map<number, Painted[]>());
  const [paints, setPaints] = useState(0);
  const onPaint = useCallback((block: number, next: Painted[] | null) => {
    if (next) painted.current.set(block, next);
    else painted.current.delete(block);
    setPaints((n) => n + 1);
  }, []);
  const chosen = useEditor((s) => (s.selected.size === 1 ? [...s.selected][0]! : null));
  const chosenMark = chosen ? marks.byId.get(chosen) : undefined;
  /** What the handles belong to: the selected label, or words that a finger chose. */
  const held = chosenMark ? (cursor ?? chosenMark) : near ? cursor : null;
  useTextKeys(part, passage);
  useEffect(() => {
    if (!cursor) return;
    session.onPickClass = () => mark(session, part, passage, cursor);
    return () => {
      session.onPickClass = null;
    };
  }, [session, part, passage, cursor]);

  // Whatever was selected in the list, with a key or by searching has to be on screen.
  const goal = cursor?.start ?? chosenMark?.start;
  const found = finds.current?.start;
  const latest = useRef(reveal);
  latest.current = reveal;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another label may start here too
  useEffect(() => {
    if (goal !== undefined) latest.current(goal);
  }, [goal, chosen]);
  useEffect(() => {
    if (found !== undefined) latest.current(found);
  }, [found]);

  // --- The mouse, and fingers ---------------------------------------------------------------

  /** The labels at a point, the shortest first. */
  const under = (x: number, y: number): string[] => {
    const hits: Painted[] = [];
    for (const [index, list] of painted.current) {
      const box = elementOf(index)?.getBoundingClientRect();
      if (!box || y < box.top - LEADING || y > box.bottom + LEADING) continue;
      const [px, py] = [x - box.left, y - box.top];
      const inside = (r: { x: number; y: number; w: number; h: number } | null, slack = 0) =>
        !!r && px >= r.x && px <= r.x + r.w && py >= r.y - slack && py <= r.y + r.h + slack;
      for (const p of list) {
        if (p.mark.theirs) continue;
        if (inside(p.name)) return [p.mark.label.id];
        if (p.rects.some((r) => inside(r, slackOf(session)))) hits.push(p);
      }
    }
    hits.sort((a, b) => a.mark.end - a.mark.start - (b.mark.end - b.mark.start));
    return hits.map((p) => p.mark.label.id);
  };

  const click = (event: globalThis.PointerEvent) => {
    const how = event.pointerType === "mouse" ? "mouse" : "touch";
    // While labels are linked, their class is not the question.
    markingOf(session).setState({ near: session.state.linkMode ? null : how });
    const hits = under(event.clientX, event.clientY);
    const { selected } = session.state;
    const several = event.metaKey || event.ctrlKey || event.shiftKey;
    if (hits.length) {
      // Clicking again goes on to the longer label around it.
      const at = selected.size === 1 ? hits.findIndex((id) => selected.has(id)) : -1;
      // The bar below a text has the class of a label. A chat has none, so it comes to the words.
      markingOf(session).setState({ cursor: null, ...(roomy && { near: null }) });
      return session.select([hits[(at + 1) % hits.length]!], several ? "toggle" : "replace");
    }
    const { linkMode, linking } = session.state;
    const isMention = linkMode === "same" && linking !== null;
    if (several || (linkMode && !isMention)) return;
    if (!isMention) session.select([]);
    const place = placeAt(event.clientX, event.clientY);
    const word = place?.part === part ? passage.wordAt(place.unit) : null;
    const block = word && elementOf(passage.blockAt(word.start));
    const box = block?.getBoundingClientRect();
    const near =
      box &&
      measure(block!, word!).some(
        (r) =>
          Math.abs(event.clientX - box.left - r.x - r.w / 2) <= r.w / 2 + 2 &&
          Math.abs(event.clientY - box.top - r.y - r.h / 2) <= r.h / 2 + slackOf(session),
      );
    const free = near && !session.state.readOnly && canLabel;
    if (isMention) {
      // A word nobody marked yet, such as a pronoun, is marked and joined at once.
      if (free) markMention(session, part, passage, word!);
      return;
    }
    setCursor(session, free ? { part, start: word!.start, end: word!.end } : null, how);
  };

  /** Whether a finger is marking words, so the page must not scroll. */
  const holding = useRef(false);
  useEffect(() => {
    const element = root.current!;
    const stay = (e: Event) => holding.current && e.preventDefault();
    element.addEventListener("touchmove", stay, { passive: false });
    element.addEventListener("contextmenu", stay); // a finger that rests opens no menu
    // Shift selects several labels. The browser would select all the text up to there.
    const keep = (e: MouseEvent) => e.shiftKey && e.preventDefault();
    element.addEventListener("mousedown", keep);
    return () => {
      element.removeEventListener("touchmove", stay);
      element.removeEventListener("contextmenu", stay);
      element.removeEventListener("mousedown", keep);
    };
  }, []);

  /** A finger taps to choose a word, scrolls, or rests on a word and then marks from there. */
  const touch = (event: PointerEvent) => {
    const from = placeAt(event.clientX, event.clientY)?.unit ?? null;
    const word = from === null ? null : passage.wordAt(from);
    const canMark =
      !!word && canLabel && !session.state.readOnly && session.state.linkMode !== "once";
    const stop = new AbortController();
    const edge = edgeScroll(root.current!);
    const timer = setTimeout(() => {
      if (!canMark) return;
      holding.current = true;
      setDragging(true);
      navigator.vibrate?.(8);
      setCursor(session, { part, ...word }, "touch");
    }, HOLD);
    const end = () => {
      clearTimeout(timer);
      stop.abort();
      edge.stop();
      holding.current = false;
      setDragging(false);
    };
    const on = <T extends "pointermove" | "pointerup" | "pointercancel">(
      name: T,
      run: (e: globalThis.PointerEvent) => void,
    ) => window.addEventListener(name, run, { signal: stop.signal });
    const far = (e: globalThis.PointerEvent) =>
      Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) > 10;
    on("pointermove", (e) => {
      if (!holding.current) return far(e) ? end() : undefined;
      edge.to(e.clientY);
      const to = placeAt(e.clientX, e.clientY);
      if (to?.part !== part || !word) return;
      const words = passage.snap({
        start: Math.min(word.start, to.unit),
        end: Math.max(word.end, to.unit),
      });
      if (words) setCursor(session, { part, ...words }, "touch");
    });
    on("pointerup", (e) => {
      const marked = holding.current;
      end();
      const { cursor } = markingOf(session).getState();
      if (!marked) click(e);
      else if (cursor && session.state.linkMode === "same")
        markMention(session, part, passage, cursor);
    });
    on("pointercancel", end);
  };

  /** What the browser selected, as far as it lies in this text. */
  const selection = (): Range | null => {
    const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
    if (!range || range.collapsed || !range.intersectsNode(root.current!)) return null;
    const start = placeOf(range.startContainer, range.startOffset);
    const end = placeOf(range.endContainer, range.endOffset);
    return {
      start: start?.part === part ? start.unit : 0,
      end: end?.part === part ? end.unit : text.length,
    };
  };

  /** From where the mouse went down to where it is. */
  const dragged = (from: number | null, event: globalThis.PointerEvent): Range | null => {
    const to = placeAt(event.clientX, event.clientY);
    if (from === null || to?.part !== part || to.unit === from) return null;
    return { start: Math.min(from, to.unit), end: Math.max(from, to.unit) };
  };

  const press = (event: PointerEvent) => {
    if (event.button !== 0 || (event.target as Element).closest("[data-handle], button, a")) return;
    if (event.pointerType !== "mouse") return touch(event);
    const from = placeAt(event.clientX, event.clientY)?.unit ?? null;
    pinned.current = from === null ? null : passage.blockAt(from);
    const stop = new AbortController();
    window.addEventListener(
      "pointerup",
      (up) => {
        stop.abort();
        pinned.current = null;
        const moved = Math.hypot(up.clientX - event.clientX, up.clientY - event.clientY) > 5;
        // Chrome selects nothing when a drag starts exactly in the middle of a letter.
        const wanted = selection() ?? (moved ? dragged(from, up) : null);
        if (!wanted) return click(up);
        if (session.state.readOnly) return;
        const exact = up.altKey || event.altKey;
        const words = exact ? passage.trim(wanted) : passage.snap(wanted);
        window.getSelection()?.removeAllRanges();
        if (!words) return;
        const near = session.state.linkMode ? null : "mouse";
        markingOf(session).setState({ near });
        if (session.state.linkMode === "same") markMention(session, part, passage, words);
        else if (!mark(session, part, passage, words)) setCursor(session, { part, ...words }, near);
      },
      { signal: stop.signal },
    );
    window.addEventListener("pointercancel", () => stop.abort(), { signal: stop.signal });
  };

  const items = long
    ? virtual.getVirtualItems().map((v) => ({ index: v.index, top: v.start - above }))
    : Array.from({ length: blocks }, (_, index) => ({ index, top: null }));

  return (
    <div
      data-text={part}
      // Labels count its characters, and those of a translation are others.
      translate="no"
      onPointerDown={canLabel ? press : undefined}
      onPointerMove={(e) => {
        if (canLabel && !e.buttons && e.pointerType === "mouse")
          session.hover(under(e.clientX, e.clientY)[0] ?? null);
      }}
      onPointerLeave={() => session.hover(null)}
      className={cn(
        "[overflow-wrap:anywhere]",
        roomy && "max-w-[36em]",
        !passage.formatted && "whitespace-pre-wrap",
        canLabel &&
          "cursor-text selection:bg-(--words) pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
        linking && "cursor-crosshair",
        className,
      )}
      style={{
        fontSize: size,
        lineHeight: line / size,
        ["--words" as string]: color && `color-mix(in srgb, ${color} 35%, transparent)`,
      }}
    >
      <div
        ref={root}
        className="relative"
        style={{ height: long ? virtual.getTotalSize() : undefined }}
      >
        {items.map(({ index, top }) => {
          const end = passage.blocks[index + 1]!;
          const start = passage.blocks[index]!;
          const block = (
            <Block
              key={index}
              passage={passage}
              index={index}
              marks={marks.byBlock[index]!}
              finds={finds.byBlock.get(index) ?? NONE}
              cursor={cursor && cursor.start < end && cursor.end > start ? cursor : null}
              layout={layout}
              roomy={roomy}
              onPaint={onPaint}
            />
          );
          if (top === null) return block;
          return (
            <div
              key={index}
              data-index={index}
              ref={virtual.measureElement}
              className="absolute inset-x-0 top-0"
              style={{ transform: `translateY(${top}px)` }}
            >
              {block}
            </div>
          );
        })}
        {hasRelations && !comparing && (
          <Arrows root={root} painted={painted.current} roomy={roomy} version={paints} />
        )}
        {held && !linking && !session.state.readOnly && (
          <Handles
            root={root}
            passage={passage}
            part={part}
            range={held}
            version={paints}
            dragging={dragging}
            onMove={(next) => {
              setDragging(true);
              markingOf(session).setState({ cursor: { part, ...next } });
            }}
            onDone={(next) => {
              setDragging(false);
              if (!chosenMark) return;
              markingOf(session).setState({ cursor: null });
              if (!next) return;
              const data = passage.moved(chosenMark.label.data, next);
              session.update(chosenMark.label.id, { data });
            }}
          />
        )}
        {held && near && !small && !dragging && !linking && !session.state.readOnly && (
          <Palette
            root={root}
            passage={passage}
            range={held}
            label={chosenMark?.label}
            hasBar={roomy}
            version={paints}
          />
        )}
      </div>
    </div>
  );
}

const NONE: never[] = [];
/** A click this many pixels above or below a word still means it. A finger is less exact. */
const slackOf = (session: EditorSession): number =>
  markingOf(session).getState().near === "touch" ? 9 : 4;
