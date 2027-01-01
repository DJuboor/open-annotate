/**
 * A block of the text and what is drawn on it. The text never changes; labels are painted behind
 * it, so nothing moves when one appears.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Markdown } from "@/ui";
import { useClasses, useEditor } from "../context";
import { thingsIn } from "../same";
import { isSuggestion } from "../types";
import type { Span } from "./marking";
import type { Passage, Range } from "./passage";
import { measure, type Rect } from "./pieces";

export interface Mark extends Range {
  label: Span;
  /** Labels that share words are underlined below each other. */
  lane: number;
  /** Made by the person a reviewer compares with. */
  theirs: boolean;
  /** Both people labeled these words the same way. */
  agreed: boolean;
  /** It needs a relation and has none yet. */
  unlinked: boolean;
  /** The number of the thing it is, when other words are the same thing. */
  thing?: number;
}
export interface Painted {
  mark: Mark;
  rects: Rect[];
  /** Where the name of the class stands, when there is room for it above the first word. */
  name: (Rect & { full: number }) | null;
}

const LANES = 4;
const NAME = 14; // height of a name
const GAP = 6; // between two names
const TAG = 18; // the number of a thing, behind the name
const LEAST = 26; // a name with less room is only a dot

const FONT = '600 11px "Hanken Grotesk Variable"';
let pen: CanvasRenderingContext2D | null = null;
const widths = new Map<string, number>();
function widthOf(name: string): number {
  let width = widths.get(name);
  if (width === undefined) {
    pen ??= document.createElement("canvas").getContext("2d");
    if (pen) pen.font = FONT;
    width = Math.ceil((pen?.measureText(name).width ?? name.length * 6) * 1.03) + 1;
    if (document.fonts?.check(FONT)) widths.set(name, width);
  }
  return width;
}

/** Finds a place for every name, shortening those that would run into the next one. */
function placeNames(
  painted: Painted[],
  names: Map<string, string>,
  passage: Passage,
  width: number,
): void {
  const lines = new Map<number, Painted[]>();
  for (const p of painted) {
    const first = p.rects[0];
    if (!p.name || !first) continue;
    const full =
      widthOf(names.get(p.mark.label.class_id) ?? "") + (p.mark.thing || p.mark.unlinked ? TAG : 0);
    const x = passage.isRtl(p.mark.start) ? Math.max(0, first.x + first.w - full) : first.x;
    p.name = { x, y: first.y - NAME + 1, w: full, h: NAME, full };
    const line = Math.round(first.y);
    lines.set(line, [...(lines.get(line) ?? []), p]);
  }
  for (const line of lines.values()) {
    line.sort((a, b) => a.name!.x - b.name!.x || a.mark.lane - b.mark.lane);
    let taken = Number.NEGATIVE_INFINITY;
    line.forEach(({ name }, i) => {
      const next = line.slice(i + 1).find((o) => o.name!.x > name!.x)?.name;
      const right = name!.x + name!.full;
      name!.x = Math.max(name!.x, taken);
      name!.w = Math.min(name!.full, (next ? Math.min(right, next.x - GAP) : right) - name!.x);
      if (next === undefined && name!.x > right - name!.full) name!.w = name!.full;
      name!.w = Math.min(name!.w, width - name!.x);
      if (name!.w < Math.min(LEAST, name!.full)) name!.w = DOT;
      taken = name!.x + name!.w + GAP;
    });
  }
}

const DOT = 6;

interface Props {
  passage: Passage;
  index: number;
  marks: Mark[];
  finds: (Range & { current: boolean })[];
  cursor: Range | null;
  /** Changes when lines break in other places. */
  layout: string;
  /** There is room for names between the lines. Without it, the one that is pointed at shows. */
  roomy: boolean;
  onPaint: (index: number, painted: Painted[] | null) => void;
}

/** Formatted text. Reading it takes long, and labels change often. */
const Shown = memo(({ markdown, onDrawn }: { markdown: string; onDrawn: () => void }) => (
  <Markdown className="relative" onDrawn={onDrawn}>
    {markdown}
  </Markdown>
));

export const Block = memo(function Block(props: Props) {
  const { passage, index, marks, finds, cursor, roomy, onPaint } = props;
  const from = passage.blocks[index]!;
  const markdown = passage.formatted?.markdown[index];
  const element = useRef<HTMLDivElement>(null);
  const classes = useClasses();
  const [painted, setPainted] = useState<Painted[]>([]);
  const [boxes, setBoxes] = useState<{ rects: Rect[]; look: string }[]>([]);

  // In formatted text, pictures and formulas get their size late, and wide code scrolls.
  const [changes, setChanges] = useState(0);
  const again = useCallback(() => setChanges((n) => n + 1), []);
  const isFormatted = markdown !== undefined;
  useEffect(() => {
    if (!isFormatted) return;
    const host = element.current!;
    const watch = new ResizeObserver(again);
    watch.observe(host);
    host.addEventListener("scroll", again, true);
    return () => {
      watch.disconnect();
      host.removeEventListener("scroll", again, true);
    };
  }, [isFormatted, again]);
  const layout = `${props.layout} ${changes}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: layout says that lines moved
  useLayoutEffect(() => {
    const host = element.current!;
    const next = marks.map(
      (mark): Painted => ({
        mark,
        rects: measure(host, mark),
        name:
          roomy && mark.start >= from && !(mark.theirs && mark.agreed)
            ? { x: 0, y: 0, w: 0, h: 0, full: 0 }
            : null,
      }),
    );
    // Names may be longer than the text is wide, up to the edge of the page.
    const page = (host.closest("[data-page]") ?? host).getBoundingClientRect().right - 4;
    const room = page - host.getBoundingClientRect().left;
    placeNames(next, new Map([...classes].map(([id, c]) => [id, c.name])), passage, room);
    setPainted(next);
    onPaint(index, next);
  }, [passage, from, index, marks, classes, layout, roomy, onPaint]);
  useLayoutEffect(() => () => onPaint(index, null), [index, onPaint]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: layout says that lines moved
  useLayoutEffect(() => {
    const host = element.current!;
    setBoxes([
      ...finds.map((f) => ({
        rects: measure(host, f),
        look: f.current ? "bg-accent/25 ring-2 ring-accent" : "bg-ink/15",
      })),
      ...(cursor
        ? [{ rects: measure(host, cursor), look: "bg-accent-soft ring-2 ring-accent" }]
        : []),
    ]);
  }, [finds, cursor, layout]);

  return (
    <div
      ref={element}
      data-block={index}
      data-from={from}
      className={cn("relative", isFormatted && index < passage.blocks.length - 2 && "pb-3")}
    >
      <div aria-hidden className="pointer-events-none absolute inset-0 select-none">
        {boxes.flatMap(({ rects, look }, i) =>
          rects.map((rect, k) => (
            <span
              key={`${i} ${k}`}
              className={cn("absolute rounded-xs", look)}
              style={{ left: rect.x - 1, top: rect.y, width: rect.w + 2, height: rect.h }}
            />
          )),
        )}
        {painted.map((p) => (
          <MarkView
            key={`${p.mark.theirs} ${p.mark.label.id}`}
            painted={p}
            isFirst={!roomy && p.mark.start >= from}
          />
        ))}
      </div>
      {markdown === undefined ? (
        <p data-at={0} className="relative [unicode-bidi:plaintext]">
          {passage.text.slice(from, passage.blocks[index + 1])}
        </p>
      ) : (
        <Shown markdown={markdown} onDrawn={again} />
      )}
    </div>
  );
});

function MarkView({
  painted: { mark, rects, name },
  isFirst,
}: {
  painted: Painted;
  /** Its name may show above these words, over the line before. */
  isFirst: boolean;
}) {
  const { label, lane, theirs, start, thing, unlinked } = mark;
  const owner = useClasses().get(label.class_id);
  const selected = useEditor((s) => s.selected.has(label.id));
  // All that are the same thing light up together.
  const lit = useEditor((s) => {
    const same = theirs ? undefined : thingsIn(s.labels, s.workspace.label_schema).get(label.id);
    return (same?.ids ?? [label.id]).some((id) => s.hovered === id || s.selected.has(id));
  });
  const color = owner?.color ?? "var(--ink-4)";
  const suggested = isSuggestion(label);
  const strength = theirs ? 0 : selected ? 38 : lit ? 30 : suggested ? 7 : 18;
  const line = suggested
    ? `repeating-linear-gradient(90deg, ${color} 0 4px, transparent 4px 7px)`
    : color;
  // Dark enough to read on every page, and still the color of the class.
  const ink = `color-mix(in oklab, ${color} 62%, var(--ink))`;
  const said = [lit && owner?.name, lit && thing, unlinked && "!"].filter(Boolean).join(" ");
  return (
    <>
      {rects.map((rect, i) => (
        <span key={`${rect.x} ${rect.y}`} data-label={i ? undefined : label.id}>
          <span
            className={cn(
              "absolute rounded-[4px]",
              selected && "ring-[1.5px] ring-accent",
              lit && !selected && thing && "ring-1 ring-ink/45",
              theirs && "border-[1.5px] border-dotted",
            )}
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.w,
              height: rect.h,
              background: `color-mix(in srgb, ${color} ${strength}%, transparent)`,
              borderColor: theirs ? color : undefined,
            }}
          />
          {!theirs && (
            <span
              className="absolute"
              style={{
                left: rect.x,
                top: rect.y + rect.h + 1 + Math.min(lane, LANES - 1) * 3,
                width: rect.w,
                height: 2,
                background: line,
              }}
            />
          )}
        </span>
      ))}
      {name && (
        <span
          data-name={start}
          className={cn(
            "absolute flex items-center overflow-hidden whitespace-nowrap font-[600]",
            theirs && "italic",
            lit && "z-10 rounded-xs bg-surface pr-1",
          )}
          style={{
            left: name.x,
            top: name.y,
            width: lit ? "max-content" : name.w,
            height: NAME,
            fontSize: 11,
            lineHeight: `${NAME}px`,
            color: ink,
          }}
        >
          {name.w > DOT || lit ? (
            <>
              <span className="min-w-0 truncate">{owner?.name}</span>
              {unlinked && (
                <span
                  className="ml-1 grid h-3 min-w-3 shrink-0 place-items-center rounded-full bg-need font-[700] text-on-need"
                  style={{ fontSize: 9, lineHeight: "12px" }}
                >
                  !
                </span>
              )}
              {thing && !unlinked && (
                <span
                  className="num ml-1 grid h-3 min-w-3 shrink-0 place-items-center rounded-full px-0.75 text-surface"
                  style={{ fontSize: 9, lineHeight: "12px", background: ink }}
                >
                  {thing}
                </span>
              )}
            </>
          ) : (
            <span className="size-1.5 rounded-full" style={{ background: color }} />
          )}
        </span>
      )}
      {isFirst && rects[0] && (lit || unlinked) && (
        <span
          className={cn(
            "absolute z-10 whitespace-nowrap rounded-xs px-1.5 font-[600]",
            lit ? "text-surface" : "bg-need text-on-need",
            theirs && "italic",
          )}
          style={{
            left: `max(0px, min(${rects[0].x}px, 100% - ${widthOf(said) + 12}px))`,
            top: rects[0].y - 15,
            fontSize: 11,
            lineHeight: "16px",
            background: lit ? ink : undefined,
          }}
        >
          {said}
        </span>
      )}
    </>
  );
}
