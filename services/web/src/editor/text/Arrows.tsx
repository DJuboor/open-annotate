/**
 * Links between labels. Quiet, until one of their ends is selected. When the other end is out of
 * sight, what is selected says where its links lead, and goes there.
 */
import { ArrowDown, ArrowUp, ChevronDown } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { Menu } from "@/ui";
import { useEditor, useSession } from "../context";
import { thingsIn } from "../same";
import type { EditorSession } from "../session";
import type { Painted } from "./Block";
import { inOrder, markingOf, partOf } from "./marking";
import type { Rect } from "./pieces";
import { DEEP, route, TURN } from "./route";
import { scrollerOf } from "./scrolling";

interface Arrow {
  id: string;
  type: string;
  path: string;
  middle: [number, number];
  on: boolean;
}

/** A link of a selected label to one that is out of sight. */
interface Stub {
  id: string;
  /** The other end. */
  other: string;
  words: string;
  relation: string;
  below: boolean;
}

const LISTED = 7; // of these next to a line; the panel has all of them
const BUTTON = 130; // pixels for the button that opens the list
const BESIDE = 170; // pixels at the right of the text that a list needs

export function Arrows({
  root,
  painted,
  roomy,
  version,
}: {
  root: RefObject<HTMLElement | null>;
  painted: ReadonlyMap<number, Painted[]>;
  /** There is room for all links between the lines. Without it, those of a selected label show. */
  roomy: boolean;
  /** Changes when something was drawn again. */
  version: number;
}) {
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const hovered = useEditor((s) => s.hovered);
  const hidden = useEditor((s) => s.hidden);
  const schema = useEditor((s) => s.workspace.label_schema);
  const [arrows, setArrows] = useState<Arrow[]>([]);
  /** Labels with a link to something out of sight, and where they are. */
  const [ends, setEnds] = useState<Map<string, { at: Rect; stubs: Stub[] }>>(new Map());
  const [size, setSize] = useState({ width: 0, beside: 0 });
  const scrolled = useScrolled(root);
  const deep = DEEP[roomy ? "roomy" : "tight"];
  const links = useMemo(() => {
    const types = new Map(schema.relations?.map((r) => [r.id, r]));
    return [...labels.values()].flatMap((label) => {
      const type = label.kind === "relation" && types.get(label.class_id);
      if (!type || type.means === "same" || hidden.has(label.id)) return [];
      return { id: label.id, name: type.name, ...label.data };
    });
  }, [labels, hidden, schema]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: version says that labels moved, scrolled that others are in sight
  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return; // comes again with the first labels
    const origin = host.getBoundingClientRect();
    const view = scrollerOf(host)?.getBoundingClientRect();
    const [top, bottom] = view ? [view.top - origin.top, view.bottom - origin.top] : [0, Infinity];
    const places = new Map<string, Rect>();
    for (const [block, list] of painted) {
      const box = host.querySelector(`[data-block="${block}"]`)?.getBoundingClientRect();
      for (const { mark, rects } of box ? list : []) {
        const first = rects[0];
        if (!first || mark.theirs || places.has(mark.label.id)) continue;
        const [x, y] = [box!.left - origin.left, box!.top - origin.top];
        places.set(mark.label.id, { ...first, x: first.x + x, y: first.y + y });
      }
    }
    const things = thingsIn(labels, schema);
    const isSeen = (id: string) => {
      const at = places.get(id);
      return !!at && at.y + at.h > top && at.y < bottom;
    };
    // Whatever is linked to one mention of a thing is linked to the thing.
    const lit = new Set(
      [...selected, ...(hovered ? [hovered] : [])].flatMap((id) => things.get(id)?.ids ?? [id]),
    );
    /** Of several mentions the one that is meant now, or else any that can be seen. */
    const nearest = (id: string): string => {
      const ids = things.get(id)?.ids ?? [id];
      return (
        ids.find((i) => selected.has(i) && isSeen(i)) ??
        ids.find((i) => i === hovered && isSeen(i)) ??
        (isSeen(id) ? id : (ids.find(isSeen) ?? id))
      );
    };
    const next: Arrow[] = [];
    const found = new Map<string, { at: Rect; stubs: Stub[] }>();
    for (const { id, name, source, target } of links) {
      const on = lit.has(source) || lit.has(target);
      if (!on && !roomy) continue;
      const [from, to] = on ? [nearest(source), nearest(target)] : [source, target];
      const [a, b] = [places.get(from), places.get(to)];
      if (a && b && (!on || (isSeen(from) && isSeen(to)))) {
        next.push({ id, type: name, on, ...route(a, b, next.length, deep) });
        continue;
      }
      const near = isSeen(from) ? from : isSeen(to) ? to : null;
      if (!near) continue;
      const other = near === from ? to : from;
      const end = found.get(near) ?? { at: places.get(near)!, stubs: [] };
      found.set(near, end);
      if (on) end.stubs.push({ id, other, relation: name, ...whereIs(session, near, other) });
    }
    setArrows(next.sort((a, b) => Number(a.on) - Number(b.on)));
    setEnds(found);
    const page = host.closest("[data-page]")?.getBoundingClientRect();
    setSize({ width: origin.width, beside: page ? page.right - origin.right - 24 : 0 });
  }, [
    root,
    painted,
    roomy,
    deep,
    version,
    scrolled,
    session,
    schema,
    labels,
    links,
    selected,
    hovered,
  ]);

  const focus = arrows.some((a) => a.on) || [...ends.values()].some((e) => e.stubs.length > 0);
  const wide = size.beside >= BESIDE;
  /** At the right edge the button would lie on the label and its handle. */
  const isAtEdge = (at: Rect) => at.x + at.w > size.width - BUTTON;
  return (
    <>
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 size-full overflow-visible"
        fill="none"
      >
        <defs>
          <marker
            id="oa-arrow"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            markerUnits="userSpaceOnUse"
            orient="auto"
          >
            <path d="M0.5 0.5L7.5 4L0.5 7.5Z" fill="context-stroke" />
          </marker>
        </defs>
        {arrows.map(({ id, path, on }) => (
          <path
            key={id}
            d={path}
            markerEnd="url(#oa-arrow)"
            strokeWidth={on ? 1.75 : 1.25}
            className={cn(
              "transition-opacity",
              on ? "stroke-ink" : "stroke-ink-4",
              !on && focus && "opacity-35",
            )}
          />
        ))}
        {[...ends].map(([id, { at, stubs }]) => {
          const x = at.x + Math.min(at.w / 2, 30);
          const low = at.y + at.h + deep;
          const right = stubs.length ? size.width + (wide ? 14 : 0) : x + 22;
          const back = stubs.length > 0 && !wide && isAtEdge(at);
          const way = back ? `${x - TURN} ${low}H0` : `${x + TURN} ${low}H${right}`;
          return (
            <path
              key={id}
              d={`M${x} ${at.y + at.h + 3}V${low - TURN}Q${x} ${low} ${way}`}
              strokeWidth={stubs.length ? 1.75 : 1.25}
              strokeDasharray={stubs.length ? undefined : "8 3 4 3 2 3"}
              className={cn(
                stubs.length ? "stroke-ink" : "stroke-ink-4",
                !stubs.length && focus && "opacity-35",
              )}
            />
          );
        })}
      </svg>
      {arrows
        .filter((a) => a.on)
        .map(({ id, type, middle: [x, y] }) => (
          <span
            key={id}
            aria-hidden
            className="-translate-1/2 pointer-events-none absolute z-10 select-none whitespace-nowrap rounded-full bg-ink px-2 font-[600] text-canvas"
            style={{ left: x, top: y, fontSize: 11, lineHeight: "16px" }}
          >
            {type}
          </span>
        ))}
      {[...ends].map(
        ([id, { at, stubs }]) =>
          stubs.length > 0 && (
            <Elsewhere
              key={id}
              stubs={stubs}
              wide={wide}
              style={
                wide
                  ? { left: size.width + 18, top: at.y + at.h + deep - 13, width: size.beside - 6 }
                  : { [isAtEdge(at) ? "left" : "right"]: 0, top: at.y + at.h - 3 }
              }
            />
          ),
      )}
    </>
  );
}

/** Where links lead that end out of sight: next to the line, or behind a button without room. */
function Elsewhere({
  stubs,
  wide,
  style,
}: {
  stubs: Stub[];
  wide: boolean;
  style: React.CSSProperties;
}) {
  const session = useSession();
  const go = ({ other }: Stub) => goTo(session, other);
  const sign = (below: boolean) => (below ? ArrowDown : ArrowUp);
  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute z-20 max-w-72 cursor-default select-none leading-normal"
      style={style}
    >
      {wide ? (
        <ul>
          {stubs.slice(0, LISTED).map((stub) => {
            const Sign = sign(stub.below);
            return (
              <li key={stub.id}>
                <button
                  type="button"
                  title={`${stub.relation}: ${stub.words}`}
                  onClick={() => go(stub)}
                  className="flex h-6.5 w-full items-center gap-1.5 rounded-sm px-1.5 text-left text-caption transition-colors hover:bg-hover"
                >
                  <Sign aria-hidden className="size-3 shrink-0 text-ink-3" />
                  <span className="min-w-0 truncate font-[580]">{stub.words}</span>
                  <span className="min-w-10 flex-1 truncate text-ink-3">{stub.relation}</span>
                </button>
              </li>
            );
          })}
          {stubs.length > LISTED && (
            <li className="px-1.5 text-caption text-ink-3">
              and {stubs.length - LISTED} more in the list of relations
            </li>
          )}
        </ul>
      ) : (
        <Menu
          align="end"
          trigger={
            <button
              type="button"
              className="relative flex h-7 max-w-64 items-center gap-1 rounded-full bg-ink px-2.5 font-[560] text-canvas text-caption after:absolute after:-inset-2"
            >
              <span className="truncate">
                {stubs.length > 1 ? plural(stubs.length, "link") : stubs[0]!.words}
              </span>
              <ChevronDown aria-hidden className="size-3 shrink-0" />
            </button>
          }
          items={stubs.map((stub) => ({
            icon: sign(stub.below),
            label: `${stub.words} · ${stub.relation}`,
            onSelect: () => go(stub),
          }))}
        />
      )}
    </div>
  );
}

/** Selects a label that is somewhere else. While others are linked, it only goes there. */
function goTo(session: EditorSession, id: string): void {
  const label = session.state.labels.get(id);
  if (label?.kind !== "span") return;
  if (!session.state.linkMode) session.select([id]);
  const text = markingOf(session).getState().texts.get(partOf(label));
  text?.reveal(text.passage.unitsOf(label.data).start);
}

function whereIs(session: EditorSession, near: string, other: string) {
  const { labels } = session.state;
  const [here, there] = [labels.get(near), labels.get(other)];
  if (here?.kind !== "span" || there?.kind !== "span") return { words: "", below: true };
  const { texts } = markingOf(session).getState();
  const passage = texts.get(partOf(there))?.passage;
  const words = passage?.slice(passage.unitsOf(there.data)) ?? "";
  const parts = inOrder(texts).map(([part]) => part);
  const far = parts.indexOf(partOf(there)) - parts.indexOf(partOf(here));
  const below = (far || there.data.start - here.data.start) > 0;
  return { words: words.replace(/\s+/g, " "), below };
}

/** Changes with every frame in which the page around an element scrolls. */
function useScrolled(root: RefObject<HTMLElement | null>): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const scroller = root.current && scrollerOf(root.current);
    if (!scroller) return;
    let frame = 0;
    const on = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setCount((n) => n + 1);
      });
    };
    scroller.addEventListener("scroll", on, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", on);
      cancelAnimationFrame(frame);
    };
  }, [root]);
  return count;
}
