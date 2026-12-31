/**
 * A piece of the text and what is drawn on it. The text is one text node that never changes;
 * labels are painted around it, so nothing moves when one appears.
 */

import { memo, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useClasses, useEditor } from "../context";
import { thingsIn } from "../same";
import { isSuggestion } from "../types";
import type { Span } from "./marking";
import type { Passage, Range } from "./passage";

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
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Painted {
  mark: Mark;
  rects: Rect[];
  /** Where the name of the class stands: above the first word. */
  name: (Rect & { full: number }) | null;
}

const LANES = 4;
const NAME = 14; // height of a name
const GAP = 6; // between two names
const TAG = 18; // the number of a thing, behind the name
const LEAST = 26; // a name with less room is only a dot

/** The boxes around some words, one per line, relative to the element of the block. */
export function measure(element: HTMLElement, from: number, { start, end }: Range): Rect[] {
  const node = element.querySelector("p")?.firstChild;
  if (!node) return [];
  const length = node.textContent!.length;
  const range = document.createRange();
  range.setStart(node, Math.max(0, start - from));
  range.setEnd(node, Math.min(length, end - from));
  const origin = element.getBoundingClientRect();
  const rects: Rect[] = [];
  for (const box of range.getClientRects()) {
    if (box.width < 1) continue;
    const rect = {
      x: box.left - origin.left,
      y: box.top - origin.top,
      w: box.width,
      h: box.height,
    };
    const last = rects.at(-1);
    // Texts that mix directions give several boxes for one line.
    if (
      last &&
      Math.abs(last.y - rect.y) < 4 &&
      rect.x <= last.x + last.w + 1 &&
      last.x <= rect.x
    ) {
      last.w = Math.max(last.w, rect.x + rect.w - last.x);
    } else rects.push(rect);
  }
  return rects;
}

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
  onPaint: (index: number, painted: Painted[] | null) => void;
}

export const Block = memo(function Block(props: Props) {
  const { passage, index, marks, finds, cursor, layout, onPaint } = props;
  const from = passage.blocks[index]!;
  const element = useRef<HTMLDivElement>(null);
  const classes = useClasses();
  const [painted, setPainted] = useState<Painted[]>([]);
  const [boxes, setBoxes] = useState<{ rects: Rect[]; look: string }[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: layout says that lines moved
  useLayoutEffect(() => {
    const host = element.current!;
    const next = marks.map(
      (mark): Painted => ({
        mark,
        rects: measure(host, from, mark),
        name:
          mark.start >= from && !(mark.theirs && mark.agreed)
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
  }, [passage, from, index, marks, classes, layout, onPaint]);
  useLayoutEffect(() => () => onPaint(index, null), [index, onPaint]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: layout says that lines moved
  useLayoutEffect(() => {
    const host = element.current!;
    setBoxes([
      ...finds.map((f) => ({
        rects: measure(host, from, f),
        look: f.current ? "bg-accent/25 ring-2 ring-accent" : "bg-ink/15",
      })),
      ...(cursor
        ? [{ rects: measure(host, from, cursor), look: "bg-accent-soft ring-2 ring-accent" }]
        : []),
    ]);
  }, [from, finds, cursor, layout]);

  return (
    <div ref={element} data-block={index} data-from={from} className="relative">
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
          <MarkView key={`${p.mark.theirs} ${p.mark.label.id}`} painted={p} />
        ))}
      </div>
      <p className="relative [unicode-bidi:plaintext]">
        {passage.text.slice(from, passage.blocks[index + 1])}
      </p>
    </div>
  );
});

function MarkView({ painted: { mark, rects, name } }: { painted: Painted }) {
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
            // Dark enough to read on every page, and still the color of the class.
            color: `color-mix(in oklab, ${color} 62%, var(--ink))`,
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
                  style={{
                    fontSize: 9,
                    lineHeight: "12px",
                    background: `color-mix(in oklab, ${color} 62%, var(--ink))`,
                  }}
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
    </>
  );
}
