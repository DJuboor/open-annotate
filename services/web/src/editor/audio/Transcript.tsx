/** The segments in the order of time, as a page in which people type. */
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef } from "react";
import { clock } from "@/lib/format";
import { Button } from "@/ui";
import { useEditor, useProblems, useSession } from "../context";
import { useSmall } from "../Frame";
import { FAMILY, widthOf } from "../names";
import { Row } from "./Row";
import { lengthOf, type Segment, segmentsOf } from "./segments";
import type { Piece } from "./tape";
import { useTape, useTapeState } from "./useTape";

type Line = { segment: Segment } | { gap: Piece; sounds: number };
const HANDS_OFF = 4000; // ms after scrolling in which the list does not follow the playhead

export function Transcript() {
  const tape = useTape();
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const hidden = useEditor((s) => s.hidden);
  const comparing = useEditor((s) => s.comparing);
  const readOnly = useEditor((s) => s.readOnly);
  const peaks = useTapeState((s) => s.peaks);
  const sounding = useTapeState((s) => s.sounding);
  const focus = useTapeState((s) => s.focus);
  const written = useTapeState((s) => s.written);
  const problems = useProblems();
  const wrong = useMemo(() => new Set(problems.map((p) => p.annotation_id)), [problems]);
  const small = useSmall();
  const names = useMemo(() => {
    const all = tape.classes.map((c) => c.name);
    return widthOf(all, `560 14px ${FAMILY}`, 32, [96, 208]);
  }, [tape]);
  const scroller = useRef<HTMLDivElement>(null);
  const scrolled = useRef(0);
  const all = segmentsOf(labels);
  const { layers } = tape;
  const places = layers.areUsed ? layers.places(all) : undefined;
  // Words stand in the row of their sentence. What lies in no sentence has a row of its own.
  const segments = useMemo(() => {
    if (!places) return all;
    const lost = new Set(places.outside);
    return all.filter((s) => !layers.depthOf(s.label.class_id) || lost.has(s));
  }, [layers, all, places]);
  const lost = useMemo(() => new Set(places?.outside), [places]);
  /** The row in which a segment stands. */
  const rowOf = (id: string | null | undefined) => {
    let found = places && id ? all.find((s) => s.id === id) : undefined;
    for (let s = found; s; s = places!.above(s)) found = s;
    return found?.id ?? id;
  };

  const lines = useMemo(() => {
    const pieces = peaks === "loading" ? [] : tape.unlabeled;
    const lines: Line[] = [];
    let i = 0;
    const gapUntil = (time: number) => {
      const first = i;
      while (i < pieces.length && pieces[i]!.start < time) i++;
      if (i > first)
        lines.push({
          gap: { ...pieces[first]!, end: Math.max(...pieces.slice(first, i).map((p) => p.end)) },
          sounds: i - first,
        });
    };
    for (const segment of segments) {
      gapUntil(segment.start);
      lines.push({ segment });
    }
    gapUntil(Number.POSITIVE_INFINITY);
    return lines;
  }, [tape, segments, peaks]);

  const theirs = useMemo(
    () => (comparing ? tape.compared()?.segments : undefined),
    [tape, comparing],
  );

  const indexOf = (id: string | null | undefined) =>
    id ? lines.findIndex((l) => "segment" in l && l.segment.id === id) : -1;
  const last = [...selected].at(-1);
  const kept = useRef(-1);
  const lastRow = rowOf(last);
  kept.current = indexOf(lastRow);
  const virtual = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => {
      if ("gap" in lines[i]!) return small ? 48 : 32;
      if (places) return small ? 260 : 170; // with its words, and what is below them
      return small ? 92 : 40;
    },
    overscan: 6,
    scrollPaddingEnd: places ? 0 : 64, // what is asked about a segment stands over the lower edge
    getItemKey: (i) => {
      const line = lines[i]!;
      return "segment" in line ? line.segment.id : `gap${line.gap.start}`;
    },
    // The row in which somebody types stays, however far they scroll away.
    rangeExtractor: useCallback((range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const rows = defaultRangeExtractor(range);
      const at = kept.current;
      if (at < 0 || rows.includes(at)) return rows;
      return at < rows[0]! ? [at, ...rows] : [...rows, at];
    }, []),
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new selection scrolls
  useEffect(() => {
    // The keyboard of a phone covers the lower half, so what is written stands at the top.
    const align = small && focus ? "start" : "auto";
    // A word is brought into sight by itself, see below.
    if (last !== lastRow && scroller.current?.querySelector(`[data-cell="${last}"]`)) return;
    if (kept.current >= 0) virtual.scrollToIndex(kept.current, { align });
  }, [lastRow, focus]);
  const hasSigns = useTapeState((s) => s.signs > 0);
  // A word can be below the edge although the row of its sentence is in sight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signs take room from the rows
  useEffect(() => {
    if (!places || !last) return;
    const frame = requestAnimationFrame(() =>
      scroller.current
        ?.querySelector(`[data-cell="${last}"]`)
        ?.scrollIntoView({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [places, last, hasSigns]);
  const soundingRow = rowOf(sounding);
  // Follow the playhead, but never away from where somebody types or reads.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only another segment scrolls
  useEffect(() => {
    const at = indexOf(soundingRow);
    const busy =
      scroller.current?.contains(document.activeElement) &&
      document.activeElement instanceof HTMLTextAreaElement;
    if (at < 0 || busy || !tape.player.playing) return;
    if (performance.now() - scrolled.current < HANDS_OFF) return;
    virtual.scrollToIndex(at, { align: "auto" });
  }, [soundingRow]);

  return (
    <div
      ref={scroller}
      style={{ "--names": `${names}px` } as CSSProperties}
      className="min-h-0 flex-1 overflow-y-auto pt-1 pb-16"
      onWheel={() => {
        scrolled.current = performance.now();
      }}
      onTouchMove={() => {
        scrolled.current = performance.now();
      }}
      onPointerLeave={() => session.hover(null)}
    >
      {segments.length === 0 && peaks !== "loading" && <Start readOnly={readOnly} />}
      <ul className="relative" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map(({ index, key, start }) => {
          const line = lines[index]!;
          return (
            <li
              key={key}
              ref={virtual.measureElement}
              data-index={index}
              className="absolute inset-x-0 top-0 has-[[role=listbox]]:z-10"
              style={{ transform: `translateY(${start}px)` }}
            >
              {"gap" in line ? (
                <div className="mx-2 flex min-h-8 items-center gap-3 px-2 text-caption text-ink-3 pointer-coarse:min-h-12">
                  <button
                    type="button"
                    onClick={() => {
                      session.select([]);
                      tape.seek(line.gap.start);
                      tape.reveal(line.gap);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left hover:text-ink pointer-coarse:min-h-11"
                  >
                    <span className="num w-18 shrink-0 pr-1 text-right">
                      {clock(line.gap.start)}
                    </span>
                    <span className="h-px w-6 shrink-0 border-ink-4 border-t border-dashed max-md:hidden" />
                    <span className="min-w-0 truncate">Not labeled, {lengthOf(line.gap)}</span>
                  </button>
                  {small && !readOnly && !tape.parts && (
                    <Button size="sm" onClick={() => tape.labelFrom(line.gap)}>
                      {line.sounds > 1 ? "Label the first" : "Label it"}
                    </Button>
                  )}
                </div>
              ) : (
                <Row
                  segment={line.segment}
                  selected={selected.has(line.segment.id)}
                  isActive={lastRow === line.segment.id}
                  sounding={soundingRow === line.segment.id}
                  wrong={wrong.has(line.segment.id)}
                  off={hidden.has(line.segment.label.class_id)}
                  written={
                    !!line.segment.text ||
                    !line.segment.label.class_id ||
                    written.has(line.segment.label.class_id)
                  }
                  caret={focus?.id === line.segment.id ? focus : null}
                  readOnly={readOnly}
                  theirs={theirs}
                  places={places}
                  isLost={lost.has(line.segment)}
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What to do first. */
function Start({ readOnly }: { readOnly: boolean }) {
  const small = useSmall();
  const { parts, onlyBoxes } = useTape();
  const drag = small ? "Rest a finger on" : "Drag over";
  const how = readOnly
    ? "Nothing is labeled."
    : parts
      ? `${small ? "Tap a class" : "Press the number of a class"} to label the marked part. The next one follows.`
      : onlyBoxes
        ? `${drag} a call on the spectrogram to draw a box around it.`
        : `${drag} the sound${small ? " and move it" : ""} to label a part of it.`;
  return <p className="text-pretty px-6 py-5 text-ink-2 max-md:px-4 max-md:py-3">{how}</p>;
}
