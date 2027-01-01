/**
 * Draws the recording, and what the pointer does on it: a ruler, the labels with their names, and
 * the channels one below the other. The names of the channels stand beside it, in Gutter.tsx.
 */

import { cssColor } from "@/lib/theme";
import { type Colors, drawBlock, drawMarked, ROW, RULER, TALL_ROW } from "../audio/draw";
import { type Range, type Segment, stack } from "../audio/segments";
import { FAMILY, shortened } from "../names";
import { isSuggestion } from "../types";
import { reading } from "./axis";
import type { Channel, Clock } from "./copy";
import { withTouching } from "./cut";
import { Lanes } from "./derived";
import { drawSquares, perMillivolt } from "./paper";
import { Picture } from "./picture";
import { channelsOf, MM, type Plot } from "./plot";
import { ahead, isFine, Trace, type Visible, visible } from "./trace";

const FONT = `11px ${FAMILY}`;
const LEAST = 46; // least height of a channel, and on a phone:
const LEAST_SMALL = 64;
const MOST_ROWS = 5; // of labels at the same time, more lie over each other
const PAD = 5; // pixels above and below the line of a channel
const GRIP = 5; // pixels around an edge that take hold of it
const BESIDE = 1; // pixels beyond an edge from where a drag over the channels makes a new label
const FINGER = 20; // the same for a finger
const NEAR = 8; // pixels within which edges snap to other labels ...
const PEAK = 6; // ... and moments to the highest point
const STILL = 3; // pixels the pointer may move in a click
const WAVER = 8; // pixels a finger moves without meaning it
const HOLD = 320; // ms a finger rests before it marks
const NAMED = 40; // pixels a moment needs beside it for its name
const EXTREME = 2; // times the usual height, from where only the usual is shown
const PRINTED = 2.6; // mV that an ECG at the size of paper has room for at least
const CLOSE = 14; // pixels from where the steps of the calipers are repeated along the line

type Part = "start" | "end" | "body";
interface Hit {
  ms: number;
  segment?: Segment;
  part?: Part;
  /** One of the places that a search found. */
  proposal?: number;
  isRuler?: boolean;
}
interface Drag {
  part: Part | "new" | "ruler";
  from: number;
  x: number;
  segment?: Segment;
  range: Range;
  moved: boolean;
  at: { x: number; alt: boolean };
}
/** The rows of labels, mine or those of somebody I compare with. */
interface Strip {
  title: string | null;
  segments: readonly Segment[];
  rows: number[];
  top: number;
  height: number;
  /** The latest end of each segment and all before it, to find what is in view quickly. */
  reaches: Float64Array;
}

export class Canvas {
  private readonly head = document.createElement("canvas");
  private readonly body = document.createElement("canvas");
  private readonly cursor = document.createElement("div");
  private colors!: Colors & { traces: string[]; ink4: string };
  private strips: Strip[] = [];
  private stripsFor: unknown[] = [];
  private drawnFor: unknown[] = [];
  private headHeight = 0;
  /** Where each lane begins in the box that scrolls, and at the end how high all are together. */
  private tops: number[] = [0];
  private readonly traces = new Map<number, Trace>();
  private readonly pictures = new Map<number, Picture>();
  /** For each lane where its line was drawn: the height of zero, and pixels for a unit. */
  private readonly scales = new Map<number, { zero: number; by: number }>();
  /** The height of the pointer below the names of the labels. */
  private pointerY = 0;
  /** Whether all that is on screen was there at the level it needs. */
  private isWhole = false;
  private drag: Drag | null = null;
  private readonly fingers = new Map<number, number>();
  private pan: { x: number; from: number; holding: number; moved: boolean } | null = null;
  private pinch: { apart: number; scale: number; ms: number } | null = null;
  private readonly stop: (() => void)[] = [];
  private readonly row: number;

  constructor(
    private readonly host: HTMLElement,
    /** The part of the host in which the channels scroll. */
    private readonly box: HTMLElement,
    private readonly plot: Plot,
    private readonly gutter: number,
    private readonly small: boolean,
    /** Told how high each lane is, for what stands beside them. */
    private readonly onLanes: (tops: number[]) => void,
  ) {
    this.row = small ? TALL_ROW : ROW;
    for (const canvas of [this.head, this.body]) {
      canvas.ariaHidden = "true";
      canvas.style.cssText = "display:block;pointer-events:none";
    }
    this.body.style.cssText += ";position:sticky;top:0;left:0";
    this.cursor.dataset.cursor = "";
    this.cursor.style.cssText =
      "position:absolute;top:0;bottom:0;left:0;width:1.5px;background:var(--accent);pointer-events:none;z-index:2";
    host.insertBefore(this.head, box);
    box.insertBefore(this.body, box.firstChild);
    host.append(this.cursor);
    this.readColors();

    const theme = new MutationObserver(this.readColors);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    const size = new ResizeObserver(() => {
      plot.resize(box.clientWidth - this.gutter);
      this.drawnFor = [];
      plot.wake();
    });
    size.observe(box);
    const events = new AbortController();
    const on = { signal: events.signal };
    host.addEventListener("pointerdown", this.down, on);
    host.addEventListener("pointermove", this.move, on);
    for (const kind of ["pointerup", "pointercancel"] as const)
      host.addEventListener(kind, this.lift, on);
    host.addEventListener("pointerup", this.up, on);
    host.addEventListener("pointercancel", this.cancel, on);
    host.addEventListener("pointerleave", this.leave, on);
    host.addEventListener("dblclick", this.double, on);
    host.addEventListener("wheel", this.wheel, { passive: false, ...on });
    // While a finger marks, the channels must not scroll away below it.
    host.addEventListener(
      "touchmove",
      (event) => {
        if ((this.drag || this.pinch) && event.cancelable) event.preventDefault();
      },
      { passive: false, ...on },
    );
    box.addEventListener("scroll", plot.wake, on);
    this.stop.push(
      () => theme.disconnect(),
      () => size.disconnect(),
      () => events.abort(),
      plot.store.subscribe(plot.wake),
      plot.session.store.subscribe(plot.wake),
      plot.onFrame(this.draw),
    );
    plot.snapped = (ms) => this.snap(ms);
  }

  destroy(): void {
    clearTimeout(this.pan?.holding);
    for (const stop of this.stop) stop();
    this.head.remove();
    this.body.remove();
    this.cursor.remove();
  }

  /** Gives up what is being dragged. True when there was something. */
  readonly cancel = (): boolean => {
    const held = this.drag !== null;
    this.drag = null;
    this.drawnFor = [];
    this.plot.wake();
    return held;
  };

  private readonly readColors = (): void => {
    this.colors = {
      surface: cssColor("surface"),
      sunken: cssColor("sunken"),
      line: cssColor("line"),
      ink: cssColor("ink"),
      ink2: cssColor("ink-2"),
      ink3: cssColor("ink-3"),
      ink4: cssColor("ink-4"),
      accent: cssColor("accent"),
      traces: [1, 2, 3, 4, 5].map((n) => cssColor(`trace-${n}`)),
    };
    this.drawnFor = [];
    this.plot.wake();
  };

  // --- Laying out ----------------------------------------------------------------------------

  private x(ms: number): number {
    return (ms - this.plot.view.from) * this.plot.view.scale;
  }

  private layOut(): void {
    const { plot, box, small } = this;
    const { hidden, comparing } = plot.session.state;
    const { paper } = plot.state;
    const wanted = [plot.segments, hidden, comparing, plot.state.lanes, box.clientHeight, paper];
    if (wanted.every((w, i) => w === this.stripsFor[i])) return;
    this.stripsFor = wanted;
    const theirs = plot.compared();
    this.strips = [];
    let top = RULER;
    const add = (title: string | null, all: readonly Segment[]) => {
      const segments = all.filter((s) => !hidden.has(s.label.class_id) && !hidden.has(s.id));
      const { rows, count } = stack(segments);
      const height = Math.min(MOST_ROWS, count) * this.row;
      if (title) top += ROW;
      let latest = 0;
      const reaches = Float64Array.from(segments, (s) => {
        latest = Math.max(latest, s.end);
        return latest;
      });
      this.strips.push({ title, segments, rows, top, height, reaches });
      top += height;
    };
    add(null, plot.segments);
    if (theirs) add(theirs.name, theirs.segments);
    this.headHeight = top + 4;
    this.head.style.height = `${this.headHeight}px`;

    const { lanes } = plot.state;
    const room = box.clientHeight;
    const least = small ? LEAST_SMALL : LEAST;
    const sizes = lanes.reduce((sum, l) => sum + l.size, 0);
    const unit = Math.max(least, room / Math.max(1, sizes));
    const tops = [0];
    for (const { size, channels } of lanes) {
      const isPrinted = paper && perMillivolt(plot.copy!.channels[channels[0]!]!);
      const height = Math.max(
        small ? 48 : 34,
        13 * channels.length + 8,
        Math.round(size * unit),
        isPrinted ? Math.round(PRINTED * 10 * MM) : 0,
      );
      tops.push(tops.at(-1)! + height);
    }
    // What is left by rounding goes to the last one.
    if (sizes * least <= room && Math.abs(tops.at(-1)! - room) < lanes.length + 1)
      tops[tops.length - 1] = room;
    if (tops.length !== this.tops.length || tops.some((t, i) => t !== this.tops[i])) {
      this.tops = tops;
      this.onLanes(tops);
    }
  }

  private readonly draw = (): void => {
    const { plot, drag } = this;
    if (!plot.width || !plot.view.scale || !plot.copy) return;
    if (drag?.moved) this.follow(drag);
    this.layOut();
    const x = this.x(plot.now);
    this.cursor.style.transform = `translateX(${this.gutter + x - 0.75}px)`;
    const isSeen = !plot.inParts && x >= -1 && x <= plot.width + 1;
    this.cursor.style.visibility = isSeen ? "visible" : "hidden";
    const { selected, hovered } = plot.session.state;
    const { draft, found, lanes, caliper, copy } = plot.state;
    const ratio = window.devicePixelRatio || 1;
    const state: unknown[] = [plot.view, plot.width, ratio, this.strips, this.tops, lanes];
    state.push(selected, hovered, drag?.range ?? null, draft, draft !== null && plot.now, found);
    state.push(plot.pointer, this.box.scrollTop, this.box.clientHeight, plot.lane);
    state.push(plot.parts?.marked, plot.activeClass, caliper, copy, plot.scale);
    // Until everything on screen is as fine as it should be, what arrived is drawn right away.
    if (this.isWhole && state.length === this.drawnFor.length)
      if (state.every((s, i) => s === this.drawnFor[i])) return;
    this.drawnFor = state;
    this.paintLanes(ratio);
    this.paintHead(ratio);
  };

  private prepare(canvas: HTMLCanvasElement, height: number, ratio: number) {
    const width = this.plot.width + this.gutter;
    const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(this.gutter, 0);
    return ctx;
  }

  // --- The channels --------------------------------------------------------------------------

  private paintLanes(ratio: number): void {
    const { plot, box, tops, colors } = this;
    const copy = plot.copy!;
    const { lanes } = plot.state;
    const { view, width } = plot;
    const room = box.clientHeight;
    const ctx = this.prepare(this.body, room, ratio);
    this.body.style.marginBottom = `${-room}px`;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, room);
    ctx.clip();
    const scrolled = box.scrollTop;
    const shown = lanes
      .map((lane, i) => ({ lane, i, top: tops[i]! - scrolled, height: tops[i + 1]! - tops[i]! }))
      .filter(({ top, height }) => top < room && top + height > 0);

    ctx.strokeStyle = colors.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const until = view.from + width / view.scale;
    for (const { ms } of plot.scale.ticks(view.from, until, 84 / view.scale)) {
      const x = Math.round(this.x(ms)) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, room);
    }
    ctx.globalAlpha = 0.7;
    ctx.stroke();
    ctx.globalAlpha = 1;
    this.paintBands(ctx, shown);

    const seen = new Map<Clock, Visible | null>();
    this.isWhole = true;
    for (const { lane, i, top, height } of shown) {
      const lines = lane.channels.map((i, n) => {
        const clock = copy.clocks[copy.channels[i]!.clock]!;
        if (!seen.has(clock)) {
          const part = visible(copy, clock, view, width, ratio);
          seen.set(clock, part);
          if (part && isFine(clock, part)) ahead(copy, clock, part);
          else this.isWhole = false;
        }
        let trace = this.traces.get(i);
        if (!trace) {
          trace = new Trace();
          this.traces.set(i, trace);
        }
        const part = copy.channels[i]!.picture ? null : seen.get(clock);
        const member = clock.members.indexOf(i);
        const inView = part ? trace.read(clock, member, part, view, width, ratio) : null;
        return { i, n, trace, inView };
      });
      const [channel] = lines.map(({ i }) => copy.channels[i]!);
      const extents = this.extentsOf(lane, lines, height - 2 * PAD);
      const by = (height - 2 * PAD) / (extents[0]!.high - extents[0]!.low);
      const zero = top + PAD + extents[0]!.high * by;
      this.scales.set(i, { zero, by });
      this.paintBehind(ctx, channel!, { top, height, zero: zero + channel!.offset * by, by });
      lines.forEach(({ i, n, trace, inView }) => {
        if (!inView) return;
        const own = copy.channels[i]!.color;
        const color =
          own ?? (lines.length > 1 ? colors.traces[n % colors.traces.length]! : colors.traces[0]!);
        ctx.fillStyle = ctx.strokeStyle = color;
        // Bands that lie over each other let the ones below show.
        ctx.globalAlpha = lines.length === 1 ? 1 : trace.isLine ? 0.9 : 0.6;
        trace.draw(ctx, extents[n]!, top + PAD, height - 2 * PAD, this.small ? 1.5 : 1.25);
      });
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.line;
      ctx.fillRect(0, top + height - 0.5, width, 1);
      const { offset } = channel!;
      const { low, high } = extents[0]!;
      if (height > 40) this.paintBounds(ctx, low + offset, high + offset, top, height);
    }
    this.paintEdges(ctx, shown);
    this.paintCaliper(ctx, shown);
    if (plot.pointer !== null && !this.drag) {
      ctx.fillStyle = colors.ink4;
      ctx.fillRect(Math.round(this.x(plot.pointer)), 0, 1, room);
    }
    ctx.restore();
  }

  /** What a line lies on: the squares of ECG paper, two lines of a fixed distance, or a picture. */
  private paintBehind(
    ctx: CanvasRenderingContext2D,
    channel: Channel,
    at: { top: number; height: number; zero: number; by: number },
  ): void {
    const { plot, colors } = this;
    const { copy, view, width } = plot;
    const { top, height, zero, by } = at;
    if (channel.picture && copy instanceof Lanes) {
      let picture = this.pictures.get(channel.clock);
      if (!picture) {
        picture = new Picture();
        this.pictures.set(channel.clock, picture);
      }
      const clock = copy.clocks[channel.clock]!;
      picture.draw(
        ctx,
        copy.pictureOf(clock),
        clock.step!,
        view,
        width,
        top + PAD,
        height - 2 * PAD,
      );
      return;
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, width, height);
    ctx.clip();
    const millivolt = perMillivolt(channel);
    if (millivolt)
      drawSquares(ctx, view, width, { top, height, zero, mv: by * millivolt }, colors.ink3);
    else if (channel.apart) {
      ctx.fillStyle = colors.ink4;
      ctx.globalAlpha = 0.5;
      for (const value of [channel.apart / 2, -channel.apart / 2])
        for (let x = 0; x < width; x += 6) ctx.fillRect(x, Math.round(zero - value * by), 3, 1);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  }

  /** The calipers on their lane: both ends, what lies between, and where the same would come next. */
  private paintCaliper(
    ctx: CanvasRenderingContext2D,
    shown: { i: number; top: number; height: number }[],
  ): void {
    const { plot, colors } = this;
    const found = plot.measured;
    const lane = found && (shown.find((l) => l.i === found.lane) ?? shown[0]);
    if (!found || !lane) return;
    const { top, height } = lane;
    const [a, b] = [this.x(found.start), this.x(found.end)];
    const bottom = top + height;
    ctx.fillStyle = colors.accent;
    if (b - a >= CLOSE) {
      ctx.globalAlpha = 0.6;
      const first = a % (b - a);
      for (let x = first; x <= plot.width; x += b - a)
        for (let y = Math.max(0, top); y < bottom; y += 8) ctx.fillRect(x - 0.5, y, 1, 5);
      ctx.globalAlpha = 1;
    }
    for (const x of [a, b]) ctx.fillRect(x - 0.75, 0, 1.5, Math.max(bottom, 0));
    const y = Math.max(12, Math.min(top + 12, this.box.clientHeight - 12));
    ctx.fillRect(a, y - 0.75, b - a, 1.5);
    if (!found.text) return;
    ctx.font = `600 ${FONT}`;
    ctx.textBaseline = "middle";
    const wide = ctx.measureText(found.text).width + 14;
    const x = Math.max(2, Math.min(plot.width - wide - 2, (a + b) / 2 - wide / 2));
    ctx.beginPath();
    ctx.roundRect(x, y - 10, wide, 20, 6);
    ctx.fill();
    ctx.fillStyle = colors.surface;
    ctx.fillText(found.text, x + 7, y + 0.5);
  }

  /** The values at the upper and lower edge, small at the right. */
  private paintBounds(
    ctx: CanvasRenderingContext2D,
    low: number,
    high: number,
    top: number,
    height: number,
  ): void {
    const { colors, plot } = this;
    if (!Number.isFinite(low) || !Number.isFinite(high)) return;
    ctx.font = `10px ${FAMILY}`;
    ctx.textAlign = "right";
    const digits = Math.max(0, Math.min(8, 1 - Math.floor(Math.log10(high - low))));
    const write = (value: number, y: number) => {
      const text =
        Math.abs(value) >= 1e7
          ? reading(value)
          : value.toFixed(digits).replace(/^-(0\.?0*)$/, "$1");
      const wide = ctx.measureText(text).width;
      ctx.globalAlpha = 0.75;
      ctx.fillStyle = colors.surface;
      ctx.fillRect(plot.width - wide - 7, y - 6, wide + 7, 12);
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.ink3;
      ctx.fillText(text, plot.width - 4, y);
    };
    ctx.textBaseline = "middle";
    write(high, top + 9);
    write(low, top + height - 9);
    ctx.textAlign = "left";
  }

  /** Between which values each channel of a lane is drawn. Those with the same unit share them. */
  private extentsOf(
    lane: { channels: number[]; extent: unknown },
    lines: { i: number; inView: Range | null }[],
    height: number,
  ): { low: number; high: number }[] {
    const { channels } = this.plot.copy!;
    const { paper } = this.plot.state;
    const by = new Map<string, { low: number; high: number }>();
    for (const { i, inView } of lines) {
      const channel = channels[i]!;
      const { unit, low: least, high: most, typical, offset, fixed } = channel;
      let [low, high] = [least, most];
      const millivolt = paper && perMillivolt(channel);
      const middle = inView ? (inView.start + inView.end) / 2 + offset : 0;
      if (millivolt) {
        // 10 mm for each, with zero a third from below, or what is in view in the middle.
        const all = (height / (10 * MM)) * millivolt;
        [low, high] = [-all / 3, (2 * all) / 3];
        const [start, end] = inView ? [inView.start + offset, inView.end + offset] : [0, 0];
        if (start < low || end > high) [low, high] = [middle - all / 2, middle + all / 2];
      } else if (Array.isArray(lane.extent)) [low, high] = lane.extent as [number, number];
      else if (lane.extent === "view") {
        if (inView) [low, high] = [inView.start + offset, inView.end + offset];
      } else if (fixed) [low, high] = around(fixed, channel.floats ? middle : 0);
      else if (most - least > EXTREME * (typical[1] - typical[0]) && typical[1] > typical[0]) {
        // A few spikes would press everything else into a flat line.
        const more = (typical[1] - typical[0]) * 0.35;
        low = Math.max(least, typical[0] - more);
        high = Math.min(most, typical[1] + more);
      }
      const key = unit ?? "";
      const known = by.get(key);
      if (!known) by.set(key, { low, high });
      else {
        known.low = Math.min(known.low, low);
        known.high = Math.max(known.high, high);
      }
    }
    return lines.map(({ i }) => {
      const { unit, offset } = channels[i]!;
      const { low, high } = by.get(unit ?? "")!;
      const flat = !(high > low);
      const around = flat ? Math.max(1e-6, Math.abs(high) * 0.1) : 0;
      return { low: low - offset - around, high: high - offset + around };
    });
  }

  private rangeOf(segment: Segment): Range {
    const { drag, plot } = this;
    if (!drag?.segment || !drag.moved) return segment;
    const isAlone = drag.at.alt || drag.part === "body";
    if (isAlone) return drag.segment.id === segment.id ? drag.range : segment;
    const { range, others } = withTouching(plot, drag.segment, drag.range);
    return drag.segment.id === segment.id ? range : (others.get(segment.id) ?? segment);
  }

  /** The segments of a strip that are in view, with their numbers. */
  private *inView({ segments, reaches }: Strip): Generator<[Segment, number]> {
    const { from } = this.plot.view;
    const until = from + this.plot.span;
    let [low, high] = [0, segments.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (reaches[middle]! < from) low = middle + 1;
      else high = middle;
    }
    const dragged = this.drag?.segment;
    for (let i = low; i < segments.length && segments[i]!.start <= until; i++)
      if (segments[i]!.end >= from && segments[i] !== dragged) yield [segments[i]!, i];
    const at = dragged ? segments.indexOf(dragged) : -1;
    if (at >= 0) yield [dragged!, at];
  }

  /** The heights over which a label reaches: those of its channels. */
  private stretches(names: string[] | null, shown: { i: number; top: number; height: number }[]) {
    const { lanes } = this.plot.state;
    const lit = names && this.plot.litBy(names);
    const found: [top: number, bottom: number][] = [];
    for (const { i, top, height } of shown) {
      if (lit && !lanes[i]!.channels.some((c) => lit.has(c))) continue;
      const last = found.at(-1);
      if (last && last[1] === top) last[1] = top + height;
      else found.push([top, top + height]);
    }
    return found;
  }

  private colorOf(classId: string): string {
    return this.plot.classes.find((c) => c.id === classId)?.color ?? this.colors.ink3;
  }

  /** Labels as light bands behind the lines, and moments as lines. */
  private paintBands(
    ctx: CanvasRenderingContext2D,
    shown: { i: number; top: number; height: number }[],
  ): void {
    const { selected, hovered } = this.plot.session.state;
    const [mine, theirs] = this.strips;
    if (theirs) {
      for (const [segment] of this.inView(theirs)) {
        const { start, end } = segment;
        ctx.strokeStyle = this.colorOf(segment.label.class_id);
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        for (const [top, bottom] of this.stretches(channelsOf(segment.label), shown))
          for (const at of end > start ? [start, end] : [start]) {
            ctx.moveTo(this.x(at), top);
            ctx.lineTo(this.x(at), bottom);
          }
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    for (const [segment] of this.inView(mine!)) {
      const { start, end } = this.rangeOf(segment);
      const isStrong = selected.has(segment.id) || hovered === segment.id;
      ctx.fillStyle = this.colorOf(segment.label.class_id);
      const [from, to] = [this.x(start), this.x(end)];
      const isLine = to - from < 1.5;
      ctx.globalAlpha = isLine ? (isStrong ? 1 : 0.55) : isStrong ? 0.26 : 0.13;
      for (const [top, bottom] of this.stretches(channelsOf(segment.label), shown))
        if (isLine) ctx.fillRect(from - 0.75, top, 1.5, bottom - top);
        else ctx.fillRect(from, top, to - from, bottom - top);
    }
    ctx.globalAlpha = 1;
    this.paintProposals(ctx, shown);
  }

  private paintProposals(
    ctx: CanvasRenderingContext2D,
    shown: { i: number; top: number; height: number }[],
  ): void {
    const { plot } = this;
    const { found } = plot.state;
    if (!found) return;
    const { from } = plot.view;
    const until = from + plot.span;
    const color = this.colorOf(found.classId);
    ctx.fillStyle = ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    const parts = this.stretches(found.channels, shown);
    ctx.setLineDash([4, 3]);
    for (const { range } of plot.proposed) {
      if (range.start > until) break;
      if (range.end < from) continue;
      const [a, b] = [this.x(range.start), this.x(range.end)];
      ctx.beginPath();
      for (const [top, bottom] of parts) {
        ctx.globalAlpha = 0.09;
        if (b - a > 2) ctx.fillRect(a, top, b - a, bottom - top);
        for (const x of b - a > 2 ? [a, b] : [a]) {
          ctx.moveTo(x, top);
          ctx.lineTo(x, bottom);
        }
      }
      ctx.globalAlpha = 1;
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  /** The edges of what is selected, with something to take hold of, and what is being marked. */
  private paintEdges(
    ctx: CanvasRenderingContext2D,
    shown: { i: number; top: number; height: number }[],
  ): void {
    const { plot, drag, colors, box, small } = this;
    const [wide, tall] = small ? [10, 34] : [5, 20];
    for (const segment of plot.selected) {
      const { start, end } = this.rangeOf(segment);
      if (plot.isInParts(segment.label.class_id)) continue;
      if (end < plot.view.from || start > plot.view.from + plot.span) continue;
      ctx.fillStyle = this.colorOf(segment.label.class_id);
      const parts = this.stretches(channelsOf(segment.label), shown);
      for (const at of end > start ? [start, end] : [start]) {
        const x = this.x(at);
        for (const [top, bottom] of parts) {
          ctx.fillRect(x - 0.75, top, 1.5, bottom - top);
          const middle = (Math.max(0, top) + Math.min(box.clientHeight, bottom)) / 2;
          ctx.beginPath();
          ctx.roundRect(x - wide / 2, middle - tall / 2, wide, tall, wide / 2);
          ctx.fill();
        }
      }
    }
    const { draft } = plot.state;
    if (plot.parts) this.paintMarked(ctx, 0, box.clientHeight);
    const until = (plot.parts && plot.pointer) ?? plot.now;
    const fresh =
      drag?.part === "new" && drag.moved && !plot.inParts
        ? drag.range
        : draft === null
          ? null
          : { start: Math.min(draft, until), end: Math.max(draft, until) };
    if (!fresh || !plot.activeClass) return;
    const lane = plot.state.lanes[plot.lane];
    const names = plot.state.alone && lane ? plot.namesIn(lane) : null;
    const [from, to] = [this.x(fresh.start), this.x(fresh.end)];
    const own = draft === null ? null : plot.state.draftClass;
    ctx.fillStyle = this.colorOf(own ?? plot.activeClass);
    for (const [top, bottom] of this.stretches(names, shown)) {
      ctx.globalAlpha = 0.24;
      ctx.fillRect(from, top, to - from, bottom - top);
      ctx.globalAlpha = 1;
      for (const x of plot.isMoment() && draft === null ? [to] : [from, to])
        ctx.fillRect(x - 0.75, top, 1.5, bottom - top);
    }
    ctx.fillStyle = colors.accent;
  }

  /** Which parts of the same length the next class is for, when it is for parts. */
  private paintMarked(ctx: CanvasRenderingContext2D, top: number, bottom: number): void {
    const { plot, drag, colors } = this;
    const isDragged = drag?.part === "new" && drag.moved && plot.inParts;
    const dragged = isDragged ? drag.range : null;
    drawMarked(ctx, plot.parts!, dragged, plot.view, plot.width, [top, bottom], colors);
  }

  // --- The ruler and the labels --------------------------------------------------------------

  private paintHead(ratio: number): void {
    const { plot, colors, gutter } = this;
    const { view, width, scale } = plot;
    const ctx = this.prepare(this.head, this.headHeight, ratio);
    ctx.font = FONT;
    ctx.textBaseline = "middle";
    ctx.fillStyle = colors.ink3;
    if (gutter && scale.title)
      ctx.fillText(shortened(ctx, scale.title, gutter - 24), 16 - gutter, RULER / 2 + 0.5);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, this.headHeight);
    ctx.clip();
    const apart = 84 / view.scale;
    ctx.strokeStyle = colors.line;
    ctx.beginPath();
    for (const { ms, text, strong } of scale.ticks(view.from, view.from + plot.span, apart)) {
      const x = Math.round(this.x(ms)) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, this.headHeight);
      ctx.fillStyle = strong ? colors.ink : colors.ink3;
      ctx.fillText(text, x + 4, RULER / 2 + 0.5);
    }
    ctx.globalAlpha = 0.7;
    ctx.stroke();
    ctx.globalAlpha = 1;
    const { selected, hovered } = plot.session.state;
    this.strips.forEach((strip, n) => {
      if (strip.title) {
        ctx.fillStyle = colors.ink2;
        ctx.fillText(strip.title, gutter ? 6 : 12, strip.top - ROW / 2);
      }
      const names = new Map(plot.classes.map((c) => [c.id, c.name]));
      const right = new Map<number, number>(); // how far each row is taken
      const some = [...this.inView(strip)];
      some.forEach(([segment, at], k) => {
        const range = this.rangeOf(segment);
        const row = Math.min(MOST_ROWS - 1, strip.rows[at]!);
        const top = strip.top + row * this.row;
        const look = {
          selected: selected.has(segment.id),
          hovered: hovered === segment.id,
          open: isSuggestion(segment.label),
          theirs: n > 0,
        };
        const color = this.colorOf(segment.label.class_id);
        const name = segment.text || (names.get(segment.label.class_id) ?? "");
        if (range.end > range.start) {
          drawBlock(ctx, view, width, range, name, color, top, this.row, look, colors);
          return;
        }
        const x = this.x(range.start);
        let next = Number.POSITIVE_INFINITY;
        for (let j = k + 1; j < some.length && next === Number.POSITIVE_INFINITY; j++)
          if (strip.rows[some[j]![1]] === strip.rows[at]) next = this.x(some[j]![0].start);
        const isNamed = next - x > NAMED && x >= (right.get(row) ?? -NAMED);
        if (isNamed) {
          ctx.fillStyle = look.selected || look.hovered ? colors.ink : colors.ink2;
          const room = Math.min(next - x - 12, 140);
          const text = shortened(ctx, name, room);
          ctx.fillText(text, x + 7, top + this.row / 2 + 0.5);
          right.set(row, x + 7 + ctx.measureText(text).width);
        }
        ctx.fillStyle = color;
        ctx.globalAlpha = look.open || look.theirs ? 0.6 : 1;
        const thick = look.selected ? 4 : next - x < 5 ? 1.25 : 2.5;
        ctx.beginPath();
        ctx.roundRect(x - thick / 2, top + 3, thick, this.row - 5, thick / 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      });
    });
    if (plot.parts) this.paintMarked(ctx, RULER, this.headHeight);
    const at = this.drag?.moved ? this.drag.range.end : plot.pointer;
    if (at !== null) this.paintTime(ctx, at);
    ctx.restore();
  }

  /** The time under the pointer, on the ruler. */
  private paintTime(ctx: CanvasRenderingContext2D, ms: number): void {
    const { plot, colors } = this;
    ctx.font = FONT;
    const text = plot.scale.at(ms, 1 / plot.view.scale);
    const wide = ctx.measureText(text).width + 12;
    const x = Math.max(0, Math.min(plot.width - wide, this.x(ms) - wide / 2));
    ctx.fillStyle = colors.ink;
    ctx.beginPath();
    ctx.roundRect(x, 2, wide, RULER - 3, 5);
    ctx.fill();
    ctx.fillStyle = colors.surface;
    ctx.fillText(text, x + 6, RULER / 2 + 1);
  }

  // --- The pointer ---------------------------------------------------------------------------

  private hit(event: MouseEvent, finger = false): Hit {
    const { plot } = this;
    const outer = this.host.getBoundingClientRect();
    const x = event.clientX - outer.left - this.gutter;
    const y = event.clientY - outer.top;
    const { view, session } = plot;
    const ms = Math.max(0, Math.min(plot.duration, view.from + x / view.scale));
    if (y < RULER) return { ms, isRuler: true };
    const grip = (finger ? FINGER : GRIP) / view.scale;
    const edge = (s: Segment): Part | undefined => {
      const [a, b] = [ms - s.start, ms - s.end];
      if (s.end === s.start) return Math.abs(a) <= grip ? "body" : undefined;
      const inside = Math.min(grip, (s.end - s.start) / 4); // small ones can still be moved
      if (a >= -grip && a <= inside) return "start";
      if (b <= grip && b >= -inside) return "end";
      return a > 0 && b < 0 ? "body" : undefined;
    };
    const mine = this.strips[0];
    if (!mine) return { ms };
    const near = [...this.inView(mine)].filter(([s]) => edge(s));
    const isPart = (s: Segment) => plot.isInParts(s.label.class_id);
    if (y < this.headHeight) {
      const row = Math.floor((y - mine.top) / this.row);
      const found = near.filter(([, i]) => Math.min(MOST_ROWS - 1, mine.rows[i]!) === row);
      const [segment] =
        found.find(([s]) => session.state.selected.has(s.id)) ?? closest(found, ms) ?? [];
      // The edges of parts stay where they are.
      return { ms, segment, part: segment && (isPart(segment) ? "body" : edge(segment)) };
    }
    const lines = plot.state.lanes[this.laneAt(y)]?.channels ?? [];
    const here = ([s]: [Segment, number]) => {
      const own = channelsOf(s.label);
      return !isPart(s) && (!own || lines.some((i) => plot.litBy(own).has(i)));
    };
    // Whoever starts just beside the selected one means the next label, which often begins there.
    const beside = (s: Segment) => !finger && s.end > s.start && far(s, ms) > BESIDE / view.scale;
    const chosen = near.find(
      (n) =>
        session.state.selected.has(n[0].id) && here(n) && edge(n[0]) !== "body" && !beside(n[0]),
    );
    if (chosen) return { ms, segment: chosen[0], part: edge(chosen[0]) };
    const { found } = plot.state;
    if (found) {
      const places = plot.proposed.filter(
        ({ range }) => ms >= range.start - grip && ms <= range.end + grip,
      );
      const [first] = places.sort((a, b) => far(a.range, ms) - far(b.range, ms));
      if (first) return { ms, proposal: first.at };
    }
    // The one that lies closest around the pointer: a beat rather than the stretch it is in.
    const [segment] = closest(near.filter(here), ms) ?? [];
    return { ms, segment, part: segment && "body" };
  }

  private laneAt(y: number): number {
    const at = y - this.headHeight + this.box.scrollTop;
    const lane = this.tops.findIndex((top) => top > at) - 1;
    return Math.max(0, lane < 0 ? this.tops.length - 2 : lane);
  }

  private pointTo(event: MouseEvent): void {
    const { plot, host } = this;
    const outer = host.getBoundingClientRect();
    const x = event.clientX - outer.left - this.gutter;
    const y = event.clientY - outer.top;
    plot.pointer = x < 0 || x > plot.width ? null : plot.view.from + x / plot.view.scale;
    if (y >= this.headHeight) plot.lane = this.laneAt(y);
    plot.wake();
  }

  private pointAt(event: MouseEvent): void {
    this.pointerY = event.clientY - this.host.getBoundingClientRect().top - this.headHeight;
  }

  private readonly leave = (): void => {
    this.plot.pointer = null;
    this.plot.session.hover(null);
    this.plot.wake();
  };

  /** Whether a press is meant for something that lies on the drawing, such as a button. */
  private isOther(event: Event): boolean {
    return !!(event.target as Element).closest?.("button, input, [data-gutter]");
  }

  private readonly down = (event: PointerEvent): void => {
    if (event.button !== 0 || this.isOther(event)) return;
    const { plot, host } = this;
    host.focus({ preventScroll: true });
    if (event.clientX < host.getBoundingClientRect().left + this.gutter) return;
    host.setPointerCapture(event.pointerId);
    this.pointTo(event);
    this.pointAt(event);
    const finger = event.pointerType === "touch";
    if (finger) {
      plot.pointer = null;
      this.fingers.set(event.pointerId, event.clientX);
      if (this.fingers.size === 2) return this.startPinch();
    }
    const { ms, segment, part, isRuler } = this.hit(event, finger);
    const isHeld =
      segment &&
      plot.session.state.selected.has(segment.id) &&
      (part !== "body" || segment.start === segment.end);
    if (finger && !isHeld) {
      const x = event.clientX;
      const holding = window.setTimeout(() => {
        if (this.pan?.moved || plot.session.state.readOnly) return;
        this.pan = null;
        navigator.vibrate?.(8);
        const from = this.snap(ms);
        const range = { start: from, end: from };
        this.drag = { part: "new", from, x, range, moved: false, at: { x, alt: false } };
        plot.session.select([]);
      }, HOLD);
      this.pan = { x, from: plot.view.from, holding, moved: false };
      return;
    }
    // A stretch is moved by its name. Over the channels, dragging marks something new.
    const isInHead = event.clientY < host.getBoundingClientRect().top + this.headHeight;
    const isStretch = isInHead && segment && !plot.isInParts(segment.label.class_id);
    const isMoving = segment && (part !== "body" || isStretch || segment.start === segment.end);
    this.drag = {
      part: isRuler ? "ruler" : isMoving ? part! : "new",
      from: ms,
      x: event.clientX,
      segment: isMoving ? segment : undefined,
      range: isMoving ? { start: segment.start, end: segment.end } : { start: ms, end: ms },
      moved: false,
      at: { x: event.clientX, alt: event.altKey },
    };
  };

  /** Two fingers bring the recording closer, and move it along. */
  private startPinch(): void {
    clearTimeout(this.pan?.holding);
    this.pan = null;
    this.cancel();
    const { view } = this.plot;
    const [a, b] = [...this.fingers.values()] as [number, number];
    const middle = (a + b) / 2 - this.host.getBoundingClientRect().left - this.gutter;
    const ms = view.from + middle / view.scale;
    this.pinch = { apart: Math.max(20, Math.abs(a - b)), scale: view.scale, ms };
  }

  /** Whether fingers move the recording, and mark nothing. */
  private slide(event: PointerEvent): boolean {
    const { plot, pan, pinch, fingers } = this;
    if (fingers.has(event.pointerId)) fingers.set(event.pointerId, event.clientX);
    if (pinch) {
      const [a = 0, b = 0] = [...fingers.values()];
      const scale = (pinch.scale * Math.max(20, Math.abs(a - b))) / pinch.apart;
      const middle = (a + b) / 2 - this.host.getBoundingClientRect().left - this.gutter;
      plot.show(pinch.ms - middle / scale, scale);
      return true;
    }
    if (!pan) return false;
    if (Math.abs(event.clientX - pan.x) > WAVER) pan.moved = true;
    if (pan.moved) plot.show(pan.from - (event.clientX - pan.x) / plot.view.scale, plot.view.scale);
    return true;
  }

  private readonly lift = (event: PointerEvent): void => {
    const { pan } = this;
    this.fingers.delete(event.pointerId);
    if (this.pinch) {
      if (!this.fingers.size) this.pinch = null;
      return;
    }
    if (!pan) return;
    clearTimeout(pan.holding);
    this.pan = null;
    if (pan.moved || event.type === "pointercancel") return;
    this.click(this.hit(event, true), false, event);
  };

  private readonly move = (event: PointerEvent): void => {
    const { plot, drag, host } = this;
    if (this.slide(event)) return;
    this.pointAt(event);
    if (event.pointerType !== "touch" && !drag) {
      if (this.isOther(event)) return this.leave();
      this.pointTo(event);
    }
    if (!drag) {
      if (event.clientX < host.getBoundingClientRect().left + this.gutter) {
        host.style.cursor = "";
        return;
      }
      const { segment, part, isRuler, proposal } = this.hit(event);
      plot.session.hover(segment?.id ?? null);
      const can = !plot.session.state.readOnly;
      const isEdge = can && (part === "start" || part === "end");
      host.style.cursor = isEdge
        ? "ew-resize"
        : isRuler || proposal !== undefined || (segment && this.isMovable(segment)) || !can
          ? "pointer"
          : "crosshair";
      return;
    }
    drag.at = { x: event.clientX, alt: event.altKey };
    if (event.pointerType !== "touch") plot.pointer = this.hit(event).ms;
    if (drag.part === "ruler") {
      plot.now = Math.max(0, Math.min(plot.duration, this.hit(event).ms));
      return plot.wake();
    }
    if (plot.session.state.readOnly) return;
    if (Math.abs(event.clientX - drag.x) > STILL) drag.moved = true;
    plot.wake();
  };

  private isMovable(segment: Segment): boolean {
    return segment.start === segment.end;
  }

  /** Moves what is dragged to the pointer, and the view along when the pointer is outside. */
  private follow(drag: Drag): void {
    const { plot } = this;
    const { view, width } = plot;
    const x = drag.at.x - this.host.getBoundingClientRect().left - this.gutter;
    const beyond = x < 0 ? x : x > width ? x - width : 0;
    if (beyond) plot.scroll(beyond * 0.2);
    const ms = Math.max(
      0,
      Math.min(plot.duration, plot.view.from + Math.max(0, Math.min(width, x)) / view.scale),
    );
    const { segment, from } = drag;
    const snap = (at: number) => (drag.at.alt ? plot.sampleAt(at) : this.snap(at, segment?.id));
    let range: Range;
    if (!segment && plot.inParts) {
      range = plot.inParts.over(from, ms);
    } else if (!segment) {
      const [a, b] = [snap(from), snap(ms)];
      range = plot.isMoment()
        ? { start: b, end: b }
        : { start: Math.min(a, b), end: Math.max(a, b) };
    } else if (segment.start === segment.end) range = { start: snap(ms), end: snap(ms) };
    else if (drag.part === "start")
      range = { start: Math.min(snap(ms), plot.stepped(segment.end, -1)), end: segment.end };
    else if (drag.part === "end")
      range = { start: segment.start, end: Math.max(snap(ms), plot.stepped(segment.start, 1)) };
    else {
      const length = segment.end - segment.start;
      const start = Math.max(0, Math.min(plot.duration - length, segment.start + ms - from));
      const byStart = snap(start) - start;
      const byEnd = snap(start + length) - start - length;
      const by = Math.abs(byStart) <= Math.abs(byEnd) ? byStart : byEnd;
      range = { start: plot.sampleAt(start + by), end: plot.sampleAt(start + by + length) };
    }
    if (range.start !== drag.range.start || range.end !== drag.range.end) drag.range = range;
  }

  /** The edge of another label when one is close enough, the highest point, or the next sample. */
  private snap(ms: number, except?: string): number {
    const { plot } = this;
    const at = plot.sampleAt(ms);
    if (!plot.state.snap) return at;
    const moving = except ? plot.segments.find((s) => s.id === except) : undefined;
    if (moving ? moving.start === moving.end : plot.isMoment()) return this.peak(ms);
    let best = at;
    let distance = NEAR / plot.view.scale;
    for (const [s] of this.strips[0] ? this.inView(this.strips[0]) : []) {
      if (s.id === except) continue;
      for (const edge of [s.start, s.end])
        if (Math.abs(edge - ms) < distance) [best, distance] = [edge, Math.abs(edge - ms)];
    }
    return best;
  }

  /** The tip of a wave near the pointer, or the next sample. */
  private peak(ms: number): number {
    const { plot } = this;
    const drawn = this.scales.get(plot.lane);
    const below = (value: number) => (drawn ? drawn.zero - value * drawn.by - this.pointerY : 0);
    return plot.peakNear(ms, PEAK / plot.view.scale, below);
  }

  private readonly up = (event: PointerEvent): void => {
    const { plot, drag } = this;
    if (!drag) return;
    if (drag.moved) this.follow(drag);
    this.drag = null;
    this.drawnFor = [];
    plot.wake();
    const { segment, range } = drag;
    if (drag.part === "ruler") return plot.seek(drag.from);
    if (!drag.moved) {
      const many = event.shiftKey || event.metaKey || event.ctrlKey;
      return this.click(this.hit(event, event.pointerType === "touch"), many, event);
    }
    if (!segment && plot.inParts) {
      plot.session.select([]);
      return plot.inParts.markOver(range);
    }
    if (!segment) return void plot.add(range);
    plot.setTimes(segment, range, undefined, drag.at.alt);
    if (!plot.session.isDone(segment.id)) plot.session.select([segment.id]);
  };

  /** A press that did not move: it chooses what is there, or marks a moment. */
  private click({ ms, segment, proposal, isRuler }: Hit, many: boolean, event: MouseEvent): void {
    const { plot } = this;
    if (isRuler) return plot.seek(ms);
    if (proposal !== undefined) return plot.leaveOut(proposal);
    const inHead = event.clientY < this.host.getBoundingClientRect().top + this.headHeight;
    const exact = () => (event.altKey ? plot.sampleAt(ms) : this.peak(ms));
    if (!inHead && plot.state.caliper?.ends.length !== 2 && plot.state.caliper)
      return void plot.measure(exact());
    if (!inHead && plot.parts && plot.state.draft !== null) return plot.endAt(this.snap(ms));
    const isMoment = plot.isMoment() && !plot.session.state.readOnly && !inHead;
    const parts = isMoment ? null : plot.parts;
    if (parts && !segment) {
      plot.session.select([]);
      if (many) return parts.extend(parts.at(ms));
      parts.mark(parts.at(ms));
      // What happens in between begins where somebody clicked.
      if (!plot.inParts) plot.now = ms;
      return;
    }
    // In a stretch of time, a class for moments still marks a moment.
    if (segment && (!isMoment || segment.start === segment.end)) {
      plot.session.select([segment.id], many ? "toggle" : "replace");
      if (!many) plot.now = segment.end > segment.start ? ms : segment.start;
      return plot.wake();
    }
    if (isMoment) {
      const at = event.altKey ? plot.sampleAt(ms) : this.snap(ms);
      plot.now = at;
      return void plot.add({ start: at, end: at });
    }
    plot.session.select([]);
    plot.seek(ms);
  }

  private readonly double = (event: MouseEvent): void => {
    if (this.isOther(event)) return;
    const { segment } = this.hit(event);
    if (!segment || segment.start === segment.end) return;
    this.plot.session.select([segment.id]);
    this.plot.showSelection();
  };

  private readonly wheel = (event: WheelEvent): void => {
    const { plot, box } = this;
    const unit = event.deltaMode === 1 ? 16 : 1;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      return plot.zoom(Math.exp((-event.deltaY * unit) / 120), this.hit(event).ms);
    }
    // When there are more channels than fit, turning the wheel up and down moves through them.
    const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey;
    if (!sideways && box.scrollHeight > box.clientHeight + 1) return;
    event.preventDefault();
    const by = (sideways ? event.deltaX || event.deltaY : event.deltaY) * unit;
    plot.scroll(by);
    this.pointTo(event);
  };
}

const around = ([low, high]: [number, number], middle: number): [number, number] => [
  low + middle,
  high + middle,
];
const far = ({ start, end }: Range, ms: number): number => Math.max(start - ms, ms - end, 0);

/** Of labels at a time, the closest and then the shortest. */
function closest(some: [Segment, number][], ms: number): [Segment, number] | undefined {
  return some.sort(([a], [b]) => far(a, ms) - far(b, ms) || a.end - a.start - (b.end - b.start))[0];
}
