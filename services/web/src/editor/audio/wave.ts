/** The drawing of the recording, and what the pointer does on it. */

import { cssColor } from "@/lib/theme";
import { isSuggestion } from "../types";
import { cursorFor, drawBox, drawBoxes, Field, type Sides } from "./boxes";
import type { Line } from "./curves";
import {
  type Colors,
  drawBlock,
  drawMarked,
  drawMoment,
  drawNames,
  drawRuler,
  gutterFor,
  type Lane,
  LOW_SPECTRUM,
  lanesOf,
  Outline,
  ROW,
  RULER,
  SPECTRUM,
  TALL_ROW,
  TALL_SPECTRUM,
} from "./draw";
import { together } from "./layers";
import type { Sound } from "./samples";
import type { Area, Range, Segment } from "./segments";
import { drawFrequencies, Spectrum } from "./spectrum";
import { SHORTEST, type Tape } from "./tape";
import { drawWords, edgeNear, hasRoom } from "./wordMarks";
import { type Edge, moved, type Word } from "./words";

const SOUND = 112; // least height of the waveform, and on a phone:
const LOW_SOUND = 92;
const FLAT_SOUND = 48; // of the waveform above a spectrogram with boxes
const SIDE = 64; // at the left for frequencies, when there are no names
const SCALE = 48; // what they take where they stand on the spectrogram
/** Room at the left on a phone, when there is a button for each channel. */
export const THUMB = 44;
/** The least height of each waveform when there is one for every channel. */
const channelHeight = (count: number): number => (count <= 2 ? 64 : count <= 4 ? 48 : 36);
const FEW = 6; // this many classes always have their lane, more only when they are used
const GRIP = 5; // pixels around an edge that take hold of it
const BESIDE = 1; // pixels beyond an edge from where a drag on the sound makes a new segment
const NEAR = 8; // pixels within which edges snap ...
const NEAR_MS = 300; // ... but never further than this
const STILL = 3; // pixels the pointer may move in a click
const FINGER = 20; // the same as GRIP, for a finger
const WAVER = 8; // pixels a finger moves without meaning it
const HOLD = 320; // ms a finger rests before it marks

type Part = "start" | "end" | "body";
interface Hit {
  ms: number;
  segment?: Segment;
  part?: Part;
  /** The edges of a box on the spectrogram, or none of them for all of it. */
  sides?: Sides;
  classId?: string;
  channel?: number;
  /** Where a word of the selected segment begins or ends. */
  edge?: Edge;
}
interface Drag {
  part: Part | "new";
  from: number;
  x: number;
  y: number;
  /** Set when it is a box in time and frequency, as it was before. */
  box?: { before: Area; sides: Sides };
  segment?: Segment;
  /** What a click chooses, while a drag over it makes something new. */
  over?: Segment;
  classId?: string;
  /** On whose waveform, when there is one for each channel. */
  channel?: number;
  range: Area;
  /** What moves with it: the edges of other layers at the same time, and what lies in it. */
  others?: ReadonlyMap<string, Range>;
  /** The edge of a word that is moved, and the words with it. */
  edge?: Edge;
  words?: Word[];
  moved: boolean;
  /** The last position of the pointer, to go on while it is held outside. */
  at: { x: number; y: number; alt: boolean };
}

const inside = ({ start, end }: Range, ms: number): boolean => ms >= start && ms <= end;

export class Wave {
  private readonly canvas = document.createElement("canvas");
  private readonly ctx = this.canvas.getContext("2d")!;
  private readonly head = document.createElement("div");
  private readonly outline = new Outline();
  private outlines: Outline[] = []; // one for each channel
  private spectrum: Spectrum | null = null;
  private colors!: Colors;
  private bad = "";
  private lines!: Record<Line, string> & { behind: string };
  private lanes: Lane[] = [];
  /** What is on the spectrogram instead of in a lane. */
  private boxed: Lane[] = [];
  private tall = SPECTRUM;
  private lanesFor: unknown[] = [];
  private drawnFor: unknown[] = [];
  private height = 0;
  private sound = SOUND;
  /** How high the box is in which all of this scrolls. */
  private room = 0;
  private drag: Drag | null = null;
  private readonly stop: (() => void)[] = [];
  /** Fingers on the wave, by pointer id, and what they do: they move the wave until one rests. */
  private readonly fingers = new Map<number, number>();
  private pan: { x: number; from: number; holding: number; moved: boolean } | null = null;
  private pinch: { apart: number; scale: number; ms: number } | null = null;
  private readonly row: number;
  /** Room for the names, without and with channels. */
  private readonly names: number[] = [];

  constructor(
    private readonly host: HTMLElement,
    private readonly tape: Tape,
    private readonly box: HTMLElement,
    /** A phone: no names at the left, all classes in one lane, and room for fingers. */
    private readonly small = false,
  ) {
    this.row = small ? TALL_ROW : ROW;
    this.canvas.ariaHidden = "true";
    this.canvas.style.cssText = "display:block;position:sticky;left:0";
    this.head.dataset.playhead = "";
    this.head.style.cssText = `position:absolute;top:0;left:0;width:1.5px;background:var(--accent);pointer-events:none;will-change:transform`;
    host.append(this.canvas, this.head);
    this.readColors();

    const theme = new MutationObserver(this.readColors);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    const measure = () => {
      tape.resize(host.clientWidth - this.gutter);
      this.room = this.box.clientHeight;
      tape.wake();
    };
    const size = new ResizeObserver(measure);
    size.observe(host);
    size.observe(this.box);
    const events = new AbortController();
    const on = { signal: events.signal };
    host.addEventListener("pointerdown", this.down, on);
    host.addEventListener("pointermove", this.move, on);
    for (const kind of ["pointerup", "pointercancel"] as const)
      host.addEventListener(kind, this.lift, on);
    host.addEventListener("pointerup", this.up, on);
    host.addEventListener("pointercancel", this.cancel, on);
    host.addEventListener("pointerleave", () => tape.session.hover(null), on);
    host.addEventListener("dblclick", this.double, on);
    host.addEventListener("wheel", this.wheel, { passive: false, ...on });
    this.stop.push(
      () => theme.disconnect(),
      () => size.disconnect(),
      () => events.abort(),
      () => this.spectrum?.destroy(),
      tape.store.subscribe(tape.wake),
      tape.store.subscribe((now, before) => {
        if (now.channels !== before.channels) measure();
        const shown = (s: typeof now) => s.spectrum && s.samples !== "failed";
        if (tape.hasBoxes && shown(now) !== shown(before)) measure();
      }),
      tape.session.store.subscribe(tape.wake),
      tape.onFrame(this.draw),
    );
  }

  destroy(): void {
    clearTimeout(this.pan?.holding);
    for (const stop of this.stop) stop();
    this.host.replaceChildren();
  }

  /** Gives up what is being dragged. True when there was something. */
  readonly cancel = (): boolean => {
    const held = this.drag !== null;
    this.drag = null;
    this.drawnFor = [];
    this.tape.wake();
    return held;
  };

  private readonly readColors = (): void => {
    this.bad = cssColor("bad");
    this.lines = {
      pitch: cssColor("trace-2"),
      formants: cssColor("trace-3"),
      loudness: cssColor("trace-4"),
      behind: cssColor("surface"),
    };
    this.colors = {
      surface: cssColor("surface"),
      sunken: cssColor("sunken"),
      line: cssColor("line"),
      ink: cssColor("ink"),
      ink2: cssColor("ink-2"),
      ink3: cssColor("ink-3"),
      accent: cssColor("accent"),
    };
    this.drawnFor = [];
    this.tape.wake();
  };

  // --- Drawing -------------------------------------------------------------------------------

  /** Room at the left: for names, and on a phone only for the buttons of channels. */
  private get gutter(): number {
    const hasChannels = this.tape.state.channels.length > 0;
    if (this.small) return hasChannels ? THUMB : 0;
    if (this.tape.onlyBoxes && this.tape.showsSpectrum && !hasChannels) return SIDE;
    const { classes, layers } = this.tape;
    const deepest = Math.max(0, ...classes.map((c) => layers.depthOf(c.id)));
    this.names[Number(hasChannels)] ??= gutterFor(classes, hasChannels, deepest);
    return this.names[Number(hasChannels)]!;
  }

  /** The least height of the sound, or of all channels together. */
  private get low(): number {
    const { length } = this.tape.state.channels;
    if (length) return length * channelHeight(length);
    if (this.looksAtSpectrum && this.tape.showsSpectrum) return FLAT_SOUND;
    return this.small ? LOW_SOUND : SOUND;
  }

  /** Boxes are drawn on the spectrogram, and the edges of sounds are seen in it. */
  private get looksAtSpectrum(): boolean {
    return this.tape.hasBoxes || this.tape.layers.areUsed;
  }

  private x(ms: number): number {
    return (ms - this.tape.view.from) * this.tape.view.scale;
  }

  /** The spectrogram on which boxes can be drawn. */
  private get field(): Field | null {
    const { tape } = this;
    if (!tape.showsSpectrum) return null;
    const aside = this.gutter < SIDE ? SCALE : 0;
    return new Field(tape.view, tape.axis, RULER + this.sound, this.tall, aside);
  }

  private layOut(): void {
    const { tape } = this;
    const { hidden, ghosts } = tape.session.state;
    const { segments, activeClass } = tape;
    const spectrum = tape.showsSpectrum;
    const { channels, tall, signs } = tape.state;
    const wanted = [segments, hidden, ghosts, spectrum, activeClass, channels, tall, this.room, signs > 0]; // biome-ignore format: one list
    if (wanted.every((w, i) => w === this.lanesFor[i])) return;
    this.lanesFor = wanted;
    const few = tape.classes.length <= FEW;
    this.sound = this.low;
    this.tall = tall ?? (this.looksAtSpectrum ? TALL_SPECTRUM : SPECTRUM);
    const least = this.place(few);
    // What the lanes leave free makes the sound higher, or the spectrogram where the boxes are.
    const free = Math.floor(this.room - least);
    if (free < 0 && this.room && spectrum && this.looksAtSpectrum && tall === null) {
      // In a low window it is lower, so that the low frequencies are in sight.
      const least = tape.layers.areUsed ? LOW_SPECTRUM : SPECTRUM;
      this.tall = Math.max(least, this.tall + free);
      this.place(few);
    } else if (free > 0) {
      const rows = channels.length || 1;
      if (spectrum && this.looksAtSpectrum && tall === null) this.tall += free;
      else this.sound += free - (free % rows);
      this.place(few);
    }
    tape.tellTall(this.tall);
    this.host.parentElement!.style.setProperty("--sound", `${this.sound}px`);
    // Whoever made the spectrogram higher sees less of the list, but always some of it.
    const most = signs ? "45%" : tall === null ? "58%" : `100% - ${this.small ? 15 : 20}rem`;
    this.box.style.flexBasis = `min(${least}px, ${most})`;
    this.host.style.height = `${this.height}px`;
    this.head.style.height = `${this.height}px`;
  }

  /** Puts the lanes below the sound, and says how high all of it is. */
  private place(few: boolean): number {
    const { tape } = this;
    const { hidden } = tape.session.state;
    const { segments, activeClass } = tape;
    const spectrum = tape.showsSpectrum;
    const top = RULER + this.sound + (spectrum ? this.tall : 0) + 4;
    const isShown = (id: string, used: boolean) => used && !hidden.has(id);
    const shape = {
      together: this.isOneLane,
      row: this.row,
      depthOf: (id: string) => tape.layers.depthOf(id),
    };
    const [boxes, others] = spectrum
      ? [tape.lanes.filter((c) => c.bands), tape.lanes.filter((c) => !c.bands)]
      : [[], tape.lanes];
    this.boxed = boxes.length ? lanesOf(segments, boxes, isShown, top) : [];
    const lanes = lanesOf(
      segments,
      others,
      (id, used) => !hidden.has(id) && (few || used || id === activeClass),
      top,
      shape,
    );
    let end = top + this.heightOf(lanes);
    const theirs = tape.compared();
    if (theirs) {
      if (boxes.length)
        this.boxed.push(...lanesOf(theirs.segments, boxes, isShown, top, { theirs: true }));
      const other = lanesOf(theirs.segments, others, isShown, end + ROW + 4, {
        ...shape,
        theirs: true,
      });
      if (other.length) {
        const title = { classId: null, color: "", segments: [], rows: [], theirs: true };
        lanes.push({ ...title, name: theirs.name, top: end, height: ROW + 4 }, ...other);
        end += ROW + 4 + this.heightOf(other);
      }
    }
    this.lanes = lanes;
    this.height = end + 4;
    return this.height;
  }

  /** On a small screen all classes share a lane, unless they lie in each other. */
  private get isOneLane(): boolean {
    return this.small && !this.tape.layers.areUsed;
  }
  private heightOf(lanes: Lane[]): number {
    return this.isOneLane ? (lanes[0]?.height ?? 0) : lanes.reduce((sum, l) => sum + l.height, 0);
  }

  private readonly draw = (now: number): void => {
    const { tape, drag } = this;
    if (!tape.width || !tape.view.scale) return;
    if (drag?.moved) this.follow(drag);
    this.layOut();
    const x = this.x(now);
    const visible = x >= -1 && x <= tape.width + 1;
    this.head.style.transform = `translateX(${this.gutter + x - 0.75}px)`;
    this.head.style.visibility = visible ? "visible" : "hidden";
    const { samples, peaks, draft, channel, look, lines, ranges, measured } = tape.state;
    const { selected, hovered, hidden, tags } = tape.session.state;
    const { view, width, segments } = tape;
    const ratio = window.devicePixelRatio || 1;
    const state: unknown[] = [
      view,
      width,
      ratio,
      this.lanes,
      segments,
      samples,
      look,
      peaks,
      channel,
      selected,
      hovered,
    ];
    state.push(
      hidden,
      tags,
      tape.isAsked,
      drag?.range ?? null,
      drag?.words,
      draft,
      draft !== null && now,
      tape.parts?.marked,
      lines,
      ranges,
      measured,
    );
    if (state.length === this.drawnFor.length && state.every((s, i) => s === this.drawnFor[i]))
      return;
    this.drawnFor = state;
    this.paint(now, ratio);
  };

  private paint(now: number, ratio: number): void {
    const { tape, ctx, canvas, colors, height, drag } = this;
    const { view, width } = tape;
    const { state } = tape;
    const full = width + this.gutter;
    if (canvas.width !== Math.round(full * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(full * ratio);
      canvas.height = Math.round(height * ratio);
      canvas.style.width = `${full}px`;
      canvas.style.height = `${height}px`;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, full, height);
    drawNames(
      ctx,
      this.small ? this.lanes.filter((l) => l.classId === null) : this.lanes,
      tape.activeClass,
      this.gutter,
      colors,
    );

    ctx.save();
    ctx.translate(this.gutter, 0);
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    const lanesTop = this.lanes[0]?.top ?? height;
    drawRuler(ctx, view, width, height, colors);

    const samples = typeof state.samples === "string" ? null : state.samples;
    if (!samples && (state.spectrum || view.scale > 0.1)) tape.needSamples();
    const { field } = this;
    if (field && samples) {
      this.spectrum ??= new Spectrum(this.again);
      this.spectrum.draw(
        ctx,
        tape.heardFrom(samples),
        view,
        width,
        field.top,
        field.height,
        state.look,
        field.axis,
        colors.ink,
        ratio,
      );
      tape.tellTooFar(this.spectrum.isTooFar);
      if (state.lines.size) {
        const { axis, top, height } = field;
        tape.curves?.draw(ctx, view, width, top, height, axis, state.lines, this.lines, ratio);
      }
    }
    if (state.channels.length) this.paintChannels(samples, lanesTop - 4, ratio);
    else {
      const heard = samples && tape.heardFrom(samples);
      this.outline.read(tape.peaks, heard, view, width, ratio);
      const half = this.sound / 2 - 6;
      this.paintSound(this.outline, RULER + this.sound / 2, half, lanesTop - 4, ratio);
    }
    this.paintLanes(now);
    if (tape.parts)
      drawMarked(
        ctx,
        tape.parts,
        drag?.moved ? drag.range : null,
        view,
        width,
        [RULER, height],
        colors,
      );
    else if (drag?.moved) {
      ctx.fillStyle = colors.accent;
      const edges = drag.part === "start" ? [drag.range.start] : [drag.range.end];
      if (drag.edge) edges.pop();
      if (drag.part === "new" || drag.part === "body") edges.push(drag.range.start);
      const until = drag.box ? this.sound : height;
      for (const edge of edges) ctx.fillRect(this.x(edge) - 0.5, RULER, 1, until);
    }
    if (field) this.paintBoxes(field, now);
    ctx.restore();
    if (!field) return;
    ctx.save();
    ctx.translate(this.gutter, 0);
    drawFrequencies(ctx, field.axis, field.top, field.height, this.gutter < SIDE, colors);
    this.paintScales(field);
    ctx.restore();
  }

  /** What the top and the bottom mean for the lines over the spectrogram, at its right side. */
  private paintScales({ top, height }: Field): void {
    const { tape, ctx, colors } = this;
    let right = tape.width - 6;
    ctx.textAlign = "right";
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = colors.surface;
    for (const line of ["loudness", "pitch"] as const) {
      const scale = tape.state.lines.has(line) && tape.curves?.scaleOf(line);
      if (!scale) continue;
      ctx.fillStyle = this.lines[line];
      scale.forEach((text, i) => {
        const y = i ? top + height - 7 : top + 7;
        ctx.strokeText(text, right, y);
        ctx.fillText(text, right, y);
      });
      right -= 48;
    }
    ctx.textAlign = "left";
  }

  /** Draws once more, with what has arrived since. */
  private readonly again = (): void => {
    this.drawnFor = [];
    this.tape.wake();
  };

  private paintBoxes(field: Field, now: number): void {
    const { tape, ctx, colors, drag } = this;
    if (this.boxed.length)
      drawBoxes(ctx, field, tape.width, this.boxed, tape.session.state, this.areaOf, colors, tape.isAsked); // biome-ignore format: one line
    const classId = drag?.classId ?? tape.activeClass;
    const active = tape.classes.find((c) => c.id === classId);
    if (!active?.bands) return;
    const { draft } = tape.state;
    const fresh: Area | null =
      drag?.part === "new" && drag.moved
        ? drag.range
        : draft === null
          ? null
          : { start: Math.min(draft, now), end: Math.max(draft, now) };
    const look = { selected: true, hovered: false, open: false, theirs: false };
    if (fresh) drawBox(ctx, field, tape.width, fresh, "", active.color, look, colors);
  }

  /** Where a segment is now, also while it is dragged. */
  private rangeOf(segment: Segment): Range {
    return this.areaOf(segment);
  }
  private readonly areaOf = (segment: Segment): Area =>
    (!this.tape.parts &&
      (this.drag?.segment?.id === segment.id
        ? this.drag.range
        : this.drag?.others?.get(segment.id))) ||
    segment;

  /** A waveform for each channel, with the labels of who speaks on it. */
  private paintChannels(samples: Sound | null, bottom: number, ratio: number): void {
    const { tape, ctx, colors } = this;
    const { channels, channel } = tape.state;
    const height = this.sound / channels.length;
    channels.forEach((peaks, i) => {
      const top = RULER + i * height;
      this.outlines[i] ??= new Outline();
      const outline = this.outlines[i]!;
      const own = samples?.channels[i] ?? null;
      outline.read(peaks, own, tape.view, tape.width, ratio);
      ctx.fillStyle = colors.line;
      if (i) ctx.fillRect(0, top - 0.5, tape.width, 1);
      ctx.globalAlpha = channel === null || channel === i ? 1 : 0.35;
      this.paintSound(outline, top + height / 2, height / 2 - 4, bottom, ratio, i);
    });
    ctx.globalAlpha = 1;
  }

  /** A waveform: gray where nothing is labeled, in the color of the class where it is. */
  private paintSound(
    outline: Outline,
    middle: number,
    half: number,
    bottom: number,
    ratio: number,
    channel?: number,
  ): void {
    const { tape, ctx, colors } = this;
    const { selected } = tape.session.state;
    const strength = ctx.globalAlpha;
    ctx.fillStyle = colors.ink3;
    outline.fill(ctx, 0, tape.width, middle, half, ratio);
    const chosen: [number, number, string][] = [];
    for (const lane of [...this.lanes, ...this.boxed]) {
      if (lane.theirs) continue;
      const isBoxed = this.boxed.includes(lane);
      for (const segment of lane.segments) {
        // A sentence colors the sound, and the words in it only when they are chosen.
        if (lane.depth && !selected.has(segment.id)) continue;
        if (channel !== undefined && (tape.channelOfSegment(segment) ?? channel) !== channel)
          continue;
        const { start, end } = this.rangeOf(segment);
        const [from, to] = [Math.max(0, this.x(start)), Math.min(tape.width, this.x(end))];
        if (to < 0 || from > tape.width) continue;
        if (selected.has(segment.id) && !isBoxed) chosen.push([from, to, lane.color]);
        else {
          ctx.fillStyle = lane.color;
          outline.fill(ctx, from, to, middle, half, ratio);
        }
      }
    }
    for (const [from, to, color] of chosen) {
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(from, RULER, to - from, bottom - RULER);
      ctx.globalAlpha = strength;
      outline.fill(ctx, from, to, middle, half, ratio);
      const [wide, tall] = this.small ? [10, 34] : [5, 20];
      for (const x of [from, to]) {
        ctx.fillRect(x - 0.75, RULER, 1.5, bottom - RULER);
        ctx.beginPath();
        ctx.roundRect(x - wide / 2, middle - tall / 2, wide, tall, wide / 2);
        ctx.fill();
      }
      const words = this.wordsOnScreen();
      if (words && chosen.length === 1)
        drawWords(
          ctx,
          words,
          this.rangeOf(tape.selected[0]!),
          (ms) => this.x(ms),
          [middle - half - 4, middle + half],
          { color, ink: colors.ink2 },
        );
    }
  }

  /** The words of the selected segment, when their edges can be told apart. */
  private wordsOnScreen(finger = false): readonly Word[] | null {
    const { tape, drag } = this;
    const [segment, more] = tape.selected;
    const words = drag?.words ?? segment?.label.data.words;
    if (!segment || more || !words?.length || tape.parts) return null;
    if (!drag?.words && tape.places.below(segment).length) return null; // they have a lane
    return hasRoom(words, segment, tape.view.scale, finger) ? words : null;
  }

  private paintLanes(now: number): void {
    const { tape, ctx, colors, drag } = this;
    const { from, scale } = tape.view;
    const until = from + tape.width / scale;
    const { selected, hovered } = tape.session.state;
    const { isAsked } = tape;
    ctx.fillStyle = colors.line;
    if (!this.isOneLane)
      for (const { top } of this.lanes) ctx.fillRect(0, top - 0.5, tape.width, 1);
    const block = (range: Range, text: string, lane: Lane, row: number, look = {}) =>
      drawBlock(
        ctx,
        tape.view,
        tape.width,
        range,
        text,
        lane.color,
        lane.top + row * this.row,
        this.row,
        { selected: false, hovered: false, open: false, theirs: lane.theirs, ...look },
        colors,
      );
    const lost = new Set(tape.places.outside);
    for (const lane of this.lanes) {
      lane.segments.forEach((segment, i) => {
        const range = this.rangeOf(segment);
        if (range.end < from || range.start > until) return;
        const { label, id, text } = segment;
        const look = {
          selected: selected.has(id) || (isAsked && lane.theirs),
          hovered: hovered === id,
          open: isSuggestion(label),
          lost: lost.has(segment) ? this.bad : undefined,
        };
        const row = lane.rows[i]!;
        if (segment.start === segment.end) {
          const top = lane.top + row * this.row;
          const all = { ...look, theirs: lane.theirs };
          drawMoment(ctx, this.x(range.start), text, lane.color, top, this.row, all, colors);
        } else block(range, text || (this.isOneLane ? lane.name : ""), lane, row, look);
      });
    }
    const { draft } = tape.state;
    const fresh =
      drag?.part === "new" && drag.moved
        ? drag.range
        : draft === null
          ? null
          : { start: Math.min(draft, now), end: Math.max(draft, now) };
    const lane = this.lanes.find((l) => l.classId === (drag?.classId ?? tape.activeClass));
    if (fresh && lane && !tape.parts) block(fresh, "", lane, 0, { selected: true });
  }

  // --- The pointer ---------------------------------------------------------------------------

  private hit(event: MouseEvent, finger = false): Hit {
    const box = this.host.getBoundingClientRect();
    const x = event.clientX - box.left - this.gutter;
    const y = event.clientY - box.top;
    const { view, session } = this.tape;
    const ms = view.from + x / view.scale;
    const grip = (finger ? FINGER : GRIP) / view.scale;
    const edge = (s: Segment): Part | undefined => {
      const inside = Math.min(grip, (s.end - s.start) / 4); // small ones can still be moved
      const [a, b] = [ms - s.start, ms - s.end];
      if (s.start === s.end) return Math.abs(a) <= 1.6 * grip ? "body" : undefined;
      if (a >= -grip && a <= inside) return "start";
      if (b <= grip && b >= -inside) return "end";
      return a > 0 && b < 0 ? "body" : undefined;
    };
    const { parts } = this.tape;
    const { field } = this;
    if (field?.has(y) && !parts) {
      const found = this.boxAt(field, x, y, finger);
      if (found) return { ms, ...found };
      if (this.tape.isBox(this.tape.activeClass)) return { ms, classId: this.tape.activeClass };
    }
    const lanes = this.lanes.filter((l) => y >= l.top && y < l.top + l.height);
    if (!lanes.length) {
      if (y < RULER || parts) return { ms };
      const { channels } = this.tape.state;
      const row = Math.floor(((y - RULER) / this.sound) * channels.length);
      const channel = row < channels.length ? row : undefined;
      const here = (s: Segment) =>
        channel === undefined || (this.tape.channelOfSegment(s) ?? channel) === channel;
      // Whoever starts just beside the selected one means the next person, who often begins there.
      const beside = (s: Segment) =>
        !finger && Math.max(s.start - ms, ms - s.end) > BESIDE / view.scale;
      const chosen = this.tape.selected.find(
        (s) => edge(s) && edge(s) !== "body" && !beside(s) && here(s),
      );
      const words = chosen || this.tape.session.state.readOnly ? null : this.wordsOnScreen(finger);
      const [open] = this.tape.selected;
      const edge_ = words && open && here(open) && edgeNear(words, open, ms, grip);
      if (edge_) return { ms, channel, segment: open, part: "body", edge: edge_ };
      const { layers, activeClass = "" } = this.tape;
      const isWanted = (s: Segment) =>
        !layers.areUsed || s.label.class_id === activeClass || !layers.has(activeClass);
      const under = () => this.tape.segments.find((s) => inside(s, ms) && here(s) && isWanted(s));
      const segment = chosen ?? (finger ? under() : null);
      return segment
        ? { ms, channel, segment, part: edge(segment) }
        : { ms, channel, classId: this.tape.classFor(channel) };
    }
    const own = lanes.filter((l) => !l.theirs && l.classId !== null);
    const row = Math.floor((y - lanes[0]!.top) / this.row);
    const found = own.flatMap((l) => l.segments.filter((s, i) => l.rows[i] === row && edge(s)));
    // Where two segments touch, the selected one is meant.
    const segment = found.find((s) => session.state.selected.has(s.id)) ?? found[0];
    const classId = this.isOneLane ? undefined : own[0]?.classId || undefined;
    // The edges of parts stay where they are.
    return { ms, classId, segment, part: segment && (parts ? "body" : edge(segment)) };
  }

  /** The box under the pointer. Only the selected one is moved and sized. */
  private boxAt(field: Field, x: number, y: number, finger: boolean): Omit<Hit, "ms"> | null {
    const grip = finger ? FINGER : GRIP;
    const mine = this.boxed.flatMap((l) => (l.theirs ? [] : l.segments));
    const { selected } = this.tape.session.state;
    const closest = field.closest(mine, x, y, GRIP);
    for (const segment of this.tape.selected) {
      // One without frequencies gets them from a box that is drawn over it.
      const sides = segment.band && mine.includes(segment) && field.sidesAt(segment, x, y, grip);
      if (!sides) continue;
      const isEdge = sides.x || sides.y;
      // In the middle of a large one, a smaller one can be meant.
      if (isEdge || !closest || selected.has(closest.id)) return { segment, sides };
    }
    return closest ? { segment: closest } : null;
  }

  private readonly down = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const { tape, host } = this;
    host.focus({ preventScroll: true });
    if (event.clientX < host.getBoundingClientRect().left + this.gutter) {
      const { classId } = this.hit(event);
      if (classId) tape.session.pickClass(classId);
      return;
    }
    host.setPointerCapture(event.pointerId);
    const finger = event.pointerType === "touch";
    if (finger) {
      this.fingers.set(event.pointerId, event.clientX);
      if (this.fingers.size === 2) return this.startPinch();
    }
    const { ms, segment, part, sides, classId, channel, edge } = this.hit(event, finger);
    const { clientX: x, clientY: y } = event;
    const from = Math.max(0, ms);
    const canEdit = !tape.session.state.readOnly;
    const isHeld = sides ?? edge ?? (part !== "body" && segment && tape.session.state.selected.has(segment.id)); // biome-ignore format: one thought
    if (finger && !(segment && isHeld)) {
      const holding = window.setTimeout(() => {
        if (this.pan?.moved || tape.session.state.readOnly) return;
        this.pan = null;
        navigator.vibrate?.(8);
        const wanted = classId ?? tape.activeClass;
        const box = this.newBox(event, from, wanted);
        const start = box ? from : this.snap(from, channel);
        const range = { start, end: start };
        const at = { x, y, alt: false };
        const fresh = { part: "new" as const, from: start, x, y, box, classId: wanted, channel };
        this.drag = { ...fresh, range, moved: false, at };
        tape.session.select([]);
      }, HOLD);
      this.pan = { x: event.clientX, from: tape.view.from, holding, moved: false };
      return;
    }
    const range: Area = segment ?? { start: from, end: from };
    const open = tape.withoutHeight;
    const wanted = open && inside(open, from) ? open.label.class_id : (classId ?? tape.activeClass);
    // What is not selected is chosen with a click. A drag over it draws another one.
    const isOther = canEdit && segment && !sides && !part;
    this.drag = {
      part: part ?? (sides ? "body" : "new"),
      from,
      x,
      y,
      box: segment && sides ? { before: segment, sides } : this.newBox(event, from, wanted),
      segment: isOther ? undefined : segment,
      over: isOther ? segment : undefined,
      classId: wanted,
      channel: segment ? tape.channelOfSegment(segment) : channel,
      range,
      edge,
      moved: false,
      at: { x, y, alt: event.altKey },
    };
  };

  /** Where a new box begins, when the pointer is on the spectrogram and the class has boxes. */
  private newBox(event: MouseEvent, from: number, classId?: string): Drag["box"] {
    const { field, tape } = this;
    const y = event.clientY - this.host.getBoundingClientRect().top;
    if (!field?.has(y) || !tape.isBox(classId)) return undefined;
    const hz = field.frequencyAt(y);
    const before = { start: from, end: from, band: { low: hz, high: hz } };
    return { before, sides: {} };
  }

  /** Two fingers bring the sound closer, and move it along. */
  private startPinch(): void {
    clearTimeout(this.pan?.holding);
    this.pan = null;
    this.cancel();
    const { view } = this.tape;
    const [a, b] = [...this.fingers.values()] as [number, number];
    const middle = (a + b) / 2 - this.host.getBoundingClientRect().left - this.gutter;
    const ms = view.from + middle / view.scale;
    this.pinch = { apart: Math.max(20, Math.abs(a - b)), scale: view.scale, ms };
  }

  /** Whether fingers move the wave, and mark nothing. */
  private slide(event: PointerEvent): boolean {
    const { tape, pan, pinch, fingers } = this;
    if (fingers.has(event.pointerId)) fingers.set(event.pointerId, event.clientX);
    if (pinch) {
      const [a = 0, b = 0] = [...fingers.values()];
      const scale = (pinch.scale * Math.max(20, Math.abs(a - b))) / pinch.apart;
      const middle = (a + b) / 2 - this.host.getBoundingClientRect().left - this.gutter;
      tape.show(pinch.ms - middle / scale, scale);
      return true;
    }
    if (!pan) return false;
    if (Math.abs(event.clientX - pan.x) > WAVER) pan.moved = true;
    if (pan.moved) tape.show(pan.from - (event.clientX - pan.x) / tape.view.scale, tape.view.scale);
    return true;
  }

  private readonly lift = (event: PointerEvent): void => {
    const { pan, tape } = this;
    this.fingers.delete(event.pointerId);
    if (this.pinch) {
      if (!this.fingers.size) this.pinch = null;
      return;
    }
    if (!pan) return;
    clearTimeout(pan.holding);
    this.pan = null;
    if (pan.moved || event.type === "pointercancel") return;
    const { ms, segment } = this.hit(event, true);
    tape.session.select(segment ? [segment.id] : []);
    if (!tape.parts) tape.seek(Math.max(0, ms));
    else if (!segment) tape.parts.mark(tape.parts.at(ms));
  };

  private readonly move = (event: PointerEvent): void => {
    const { tape, drag, host } = this;
    if (this.slide(event)) return;
    if (!drag) {
      const { segment, part, sides, edge } = this.hit(event);
      tape.session.hover(segment?.id ?? null);
      const can = !tape.session.state.readOnly;
      const moves = edge || (can && (part === "start" || part === "end"));
      host.style.cursor = moves ? "ew-resize" : segment || !can ? "pointer" : "crosshair";
      if (can && sides) host.style.cursor = cursorFor(sides);
      return;
    }
    drag.at = { x: event.clientX, y: event.clientY, alt: event.altKey };
    if (tape.session.state.readOnly) return;
    const far = Math.abs(event.clientX - drag.x);
    if (Math.max(far, drag.box ? Math.abs(event.clientY - drag.y) : 0) > STILL) drag.moved = true;
    tape.wake();
  };

  /** Moves what is dragged to the pointer, and the view along when the pointer is outside. */
  private follow(drag: Drag): void {
    const { tape } = this;
    const { view, width } = tape;
    const x = drag.at.x - this.host.getBoundingClientRect().left - this.gutter;
    const beyond = x < 0 ? x : x > width ? x - width : 0;
    if (beyond) tape.scroll(beyond * 0.2);
    const ms = Math.max(
      0,
      Math.min(tape.duration, tape.view.from + Math.max(0, Math.min(width, x)) / view.scale),
    );
    const { field } = this;
    if (drag.box && field) return this.followBox(drag, field, ms);
    // Calls begin where people see them, and not where something else gets louder.
    const exact = drag.at.alt || tape.isBox(drag.classId);
    const moving = drag.part === "start" ? drag.segment?.start : drag.segment?.end;
    const snap = (at: number) =>
      exact ? at : this.snap(at, drag.channel, drag.segment?.id, moving);
    const { segment, from } = drag;
    if (drag.edge && segment) {
      drag.words = moved(segment.label.data.words ?? [], drag.edge, ms, segment);
      return;
    }
    let range: Range;
    if (tape.parts) range = tape.parts.over(from, ms);
    else if (!segment) {
      const [a, b] = [tape.isMoment(drag.classId) ? snap(ms) : snap(from), snap(ms)];
      range = { start: Math.min(a, b), end: Math.max(a, b) };
    } else if (drag.part === "start") {
      range = { start: Math.min(snap(ms), segment.end - SHORTEST), end: segment.end };
    } else if (drag.part === "end") {
      range = { start: segment.start, end: Math.max(snap(ms), segment.start + SHORTEST) };
    } else {
      const length = segment.end - segment.start;
      const start = Math.max(0, Math.min(tape.duration - length, segment.start + ms - from));
      const byStart = snap(start) - start;
      const byEnd = snap(start + length) - start - length;
      const by = byStart && (!byEnd || Math.abs(byStart) <= Math.abs(byEnd)) ? byStart : byEnd;
      range = { start: start + by, end: start + by + length };
    }
    if (segment && !tape.parts) {
      const moved = together(tape.layers, tape.segments, segment, range, drag.at.alt);
      if (moved.size > 1) range = moved.get(segment.id)!;
      drag.others = moved;
    }
    if (range.start !== drag.range.start || range.end !== drag.range.end) drag.range = range;
  }

  private followBox(drag: Drag, field: Field, ms: number): void {
    const { before, sides } = drag.box!;
    const y = drag.at.y - drag.y;
    if (drag.segment) {
      const by = { ms: ms - drag.from, y };
      drag.range = field.dragged(before, sides, by, this.tape.duration);
      return;
    }
    const hz = field.frequencyAt(drag.at.y - this.host.getBoundingClientRect().top);
    const first = before.band!.low;
    const band = { low: Math.min(first, hz), high: Math.max(first, hz) };
    drag.range = { start: Math.min(drag.from, ms), end: Math.max(drag.from, ms), band };
  }

  /**
   * The closest edge, start or end of a sound, or pause, when it is near enough.
   *
   * @param moving Where the edge was that is moved. Others of its person go with it.
   */
  private snap(ms: number, channel?: number, except?: string, moving?: number): number {
    const { tape } = this;
    if (!tape.state.snap) return ms;
    const near = Math.min(NEAR_MS, NEAR / tape.view.scale);
    let best = ms;
    let distance = near;
    for (const s of tape.segments) {
      if (s.start > ms + near) break;
      if (s.id === except) continue;
      for (const edge of [s.start, s.end]) {
        if (edge === moving && tape.layers.has(s.label.class_id)) continue;
        if (Math.abs(edge - ms) < distance) [best, distance] = [edge, Math.abs(edge - ms)];
      }
    }
    if (best !== ms) return best;
    const { channels } = tape.state;
    const peaks = channels[channel ?? tape.state.channel ?? -1] ?? tape.peaks;
    return peaks?.border(ms, near) ?? ms;
  }

  private readonly up = (event: PointerEvent): void => {
    const { tape, drag } = this;
    if (!drag) return;
    if (drag.moved) this.follow(drag);
    this.drag = null;
    this.drawnFor = [];
    tape.wake();
    const { range } = drag;
    const segment = drag.segment ?? (drag.moved ? undefined : drag.over);
    const { parts } = tape;
    if (drag.moved && segment && drag.words) return tape.setWords(segment, drag.words);
    if (parts && (drag.moved || !segment)) {
      tape.session.select([]);
      if (drag.moved) parts.markOver(range);
      else if (event.shiftKey) parts.extend(parts.at(drag.from));
      else parts.mark(parts.at(drag.from));
      return;
    }
    if (!drag.moved) {
      if (segment) {
        const many = event.shiftKey || event.metaKey || event.ctrlKey;
        tape.session.select([segment.id], many ? "toggle" : "replace");
      }
      return parts ? undefined : tape.seek(drag.from);
    }
    if (!segment) {
      const thin = Math.min(Math.abs(drag.at.x - drag.x), Math.abs(drag.at.y - drag.y));
      if (drag.box && thin <= STILL) return; // a line is not a box
      const made = tape.add(range, drag.classId);
      if (!made || !tape.hasText(made)) return;
      // With a finger this would open the keyboard, which covers half of the screen.
      if (event.pointerType !== "touch") tape.open(made, { type: true });
      return tape.hear(made);
    }
    tape.setTimes(segment, range, undefined, drag.at.alt);
    if (!tape.session.isDone(segment.id)) tape.session.select([segment.id]);
  };

  private readonly double = (event: MouseEvent): void => {
    const { segment } = this.hit(event);
    if (segment) this.tape.hear(segment);
  };

  private readonly wheel = (event: WheelEvent): void => {
    const { tape, host } = this;
    const unit = event.deltaMode === 1 ? 16 : 1;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const { ms } = this.hit(event);
      return tape.zoom(Math.exp((-event.deltaY * unit) / 120), ms);
    }
    // When there are more lanes than fit, turning the wheel up and down moves through them.
    const outside = host.parentElement!;
    const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey;
    if (!sideways && outside.scrollHeight > outside.clientHeight + 1) return;
    event.preventDefault();
    const by = (sideways ? event.deltaX || event.deltaY : event.deltaY) * unit;
    tape.scroll(by);
  };
}
