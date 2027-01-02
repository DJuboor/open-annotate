/**
 * What the editor for time series knows: the recording, which part of it is shown, the cursor, and
 * what is about to be marked. The canvas, the overview and the buttons draw it and call it.
 */
import { createStore } from "zustand/vanilla";
import { toast } from "@/ui";
import { Parts } from "../audio/parts";
import {
  type Range,
  resumeAt,
  type Segment,
  type SegmentLabel,
  segmentsIn,
  segmentsOf,
  uncovered,
  viewOn,
} from "../audio/segments";
import type { EditorSession } from "../session";
import { type Label, newId, type ObjectClass } from "../types";
import type { Search } from "./alike";
import type { Answer } from "./alike.worker";
import { Scale } from "./axis";
import { type Caliper, caliperOf } from "./calipers";
import { type Clock, type Copy, openCopy, REDUCED, sourcesOf } from "./copy";
import { withTouching } from "./cut";
import { Lanes } from "./derived";
import { type Planned, type ProjectLane, planned } from "./lanes";
import {
  type Change,
  changed,
  type Extent,
  type Lane,
  type Look,
  lanesOf,
  lookOf,
  rememberedLook,
  rememberLook,
  UNTOUCHED,
  withHidden,
} from "./layout";
import { type Rule, where } from "./rule";
import { Workshop } from "./workshop";

const CLOSEST = 48; // pixels between two samples
const FEW = 2.2; // samples in a pixel when a dense recording opens
const WAVES = 75; // samples in a second, from where the shape of a wave is what matters
const SEARCHED = 12; // channels at most that are compared at once
const SEEN = 24; // pixels from which on somebody can see what is in a stretch
const AIM = 4; // pixels by which people miss what they point at
const PATTERN = [128, 1024] as const; // samples in what is searched for, when there is a choice
const MOST = 20_000; // places that are proposed at once
const CALM = 300; // ms after opening, before the rest of the recording is filtered
/** Pixels of CSS for a millimeter, as browsers count them, and a printed ECG: 25 mm a second. */
export const MM = 96 / 25.4;
const PAPER = (25 * MM) / 1000;

/** Places somebody can keep as labels: those that look like another one, or that a rule finds. */
export interface Found {
  classId: string;
  channels: string[] | null;
  /** The best first. */
  places: Range[];
  /** How many of them are proposed. */
  taken: number;
  /** Those that somebody took out, as numbers in places. */
  without: ReadonlySet<number>;
  /** Set when the slider makes sense: places are sorted by how similar they are. */
  isSorted: boolean;
  /** Others that look like it have a label already. */
  areLabeled?: boolean;
}

export interface PlotState {
  /** What is shown: the recording, or the lanes that the project made of it. */
  copy: Copy | null;
  /** Lanes of the project that this recording does not have. */
  missing: readonly Planned[];
  /** Filters are off for a look at what was measured. */
  bare: boolean;
  /** The lanes of the project are being set up. */
  arranging: boolean;
  /** Distances are being measured: null while nothing is, and without ends before the first click. */
  caliper: Caliper | null;
  /** The size of a printed ECG: 25 mm for a second and 10 mm for a millivolt. */
  paper: boolean;
  /** Times are those of the clock on the wall, and not from the start. */
  byClock: boolean;
  failed: boolean;
  /** The server stopped answering while more of the recording was needed. */
  trouble: boolean;
  /** Where a segment begins that is not finished. */
  draft: number | null;
  /** The class it gets, when it began with the key of one. */
  draftClass: string | null;
  snap: boolean;
  /** Labels are about the channels under the pointer, and not about all of them. */
  alone: boolean;
  look: Look;
  lanes: Lane[];
  found: Found | null;
  /** How far a search is, from 0 to 1. */
  searching: number | null;
  /** The rule is being written. */
  ruling: boolean;
  /** The stretch that gets a name in words now, and whether somebody writes it. */
  naming: { id: string; writing: boolean } | null;
  /** A time to go to is being typed. */
  going: boolean;
}

export interface View {
  /** The time at the left edge in milliseconds. */
  readonly from: number;
  /** Pixels for a millisecond. */
  readonly scale: number;
}

/** How much of the last recording of a project was shown, which is mostly right for the next. */
const spans = new Map<string, number>();
const ELAPSED = "oa-series-elapsed"; // somebody wants times from the start, and not of the clock
/** Times are exact to a microsecond, as in the label contract. */
const exact = (ms: number): number => Math.round(ms * 1000) / 1000;

export const channelsOf = (label: SegmentLabel): string[] | null => label.data.channels ?? null;

export class Plot {
  readonly store = createStore<PlotState>()(() => ({
    copy: null,
    missing: [],
    bare: false,
    arranging: false,
    caliper: null,
    paper: false,
    byClock: true,
    failed: false,
    trouble: false,
    draft: null,
    draftClass: null,
    snap: true,
    alone: false,
    look: UNTOUCHED,
    lanes: [],
    found: null,
    searching: null,
    ruling: false,
    naming: null,
    going: false,
  }));
  readonly classes: readonly ObjectClass[];
  view: View = { from: 0, scale: 0 };
  /** Where somebody moved and zoomed to. With parts of a fixed length the view is of whole ones. */
  private wanted: View = this.view;
  /** What was to be studied before there was anything to show it in. */
  private first: Range | null = null;
  /** Set when stretches are labeled in parts of the same length. */
  parts: Parts | null = null;
  /** The classes for such parts. The others mark what happens in between. */
  private readonly inWhole = new Map<string, number>();
  /** The recording as the server has it. */
  source: Copy | null = null;
  /** The same as is shown, but always with the filters of the project. */
  main: Copy | null = null;
  /** The lanes of the project, as somebody is changing them. */
  projectLanes: readonly ProjectLane[];
  private readonly workshop = new Workshop();
  /** Width of the drawing in pixels. */
  width = 0;
  /** The cursor, in milliseconds. */
  now = 0;
  /** The pointer, while it is over the channels. */
  pointer: number | null = null;
  /** The lane that was pointed at last. */
  lane = 0;
  scale = new Scale({ kind: "time", start: 0, ms: 1000, utc: false });

  private readonly listeners = new Set<() => void>();
  private readonly forget: () => void;
  private frame = 0;
  private stop = new AbortController();
  private isClosed = false;

  constructor(readonly session: EditorSession) {
    const { label_schema, project } = session.state.workspace;
    this.classes = (label_schema.classes ?? []).filter((c) => c.kinds.includes("segment"));
    for (const { id, moments, part_ms } of this.classes) {
      const length = part_ms ?? label_schema.part_ms;
      if (length && !moments) this.inWhole.set(id, length);
    }
    this.projectLanes = label_schema.lanes ?? [];
    this.set({
      look: rememberedLook(project.id, lookOf(this.projectLanes)),
      byClock: localStorage.getItem(ELAPSED) === null,
    });
    // Dragging always makes the next label, so what was just made is done.
    session.setDrawing(true);
    void this.load();
    this.forget = session.store.subscribe((now, before) => {
      if (now.selected !== before.selected) this.selectionChanged();
      if (now.labels !== before.labels) {
        if (this.copy instanceof Lanes) this.copy.setBeats(this.segments);
        this.wake();
      }
      // What was found gets the class that is chosen now.
      const { found } = this.state;
      const { activeClass } = this;
      if (now.activeClass !== before.activeClass && found && activeClass)
        this.set({ found: { ...found, classId: activeClass } });
    });
  }

  destroy(): void {
    this.isClosed = true;
    this.forget();
    this.parts?.destroy();
    this.stop.abort();
    cancelAnimationFrame(this.frame);
    this.state.copy?.close();
    this.main?.close();
    this.source?.close();
    this.workshop.close();
    this.session.suits = () => true;
    this.session.store.setState({ drawing: false });
  }

  async load(): Promise<void> {
    const { url } = this.session.state.workspace.item;
    if (!url) return;
    this.set({ failed: false });
    try {
      const copy = await openCopy(url);
      if (this.isClosed) return copy.close();
      copy.onLoad = this.wake;
      copy.onTrouble = (error) => this.set({ trouble: !!error });
      this.source = copy;
      this.scale = new Scale(copy.axis, this.state.byClock);
      const [length] = this.inWhole.values();
      if (length && this.scale.isTime) {
        this.parts = new Parts(length, this);
        this.session.onPickClass = (classId, isGiven) => this.picked(classId, !!isGiven);
        // A stage cannot become an arousal, or the other way around.
        this.session.suits = (classId) =>
          this.selected.every((s) => this.isInParts(s.label.class_id) === this.isInParts(classId));
      }
      this.showLanes(this.projectLanes);
      if (this.width) this.openView();
    } catch {
      if (!this.isClosed) this.set({ failed: true });
    }
  }

  /** Shows the recording as the project does, or as it would with other lanes. */
  showLanes(lanes: readonly ProjectLane[]): void {
    const { source } = this;
    this.projectLanes = lanes;
    if (!source) return;
    const before = this.main;
    const all = this.scale.isTime ? planned(lanes, source.channels) : [];
    const missing = all.filter((p) => p.problem);
    // A recording with none of them is shown as it is.
    if (all.length > missing.length) {
      const main = Lanes.of(source, all, this.workshop, { before });
      main.onLoad = this.wake;
      main.setBeats(this.segments);
      this.main = main;
      setTimeout(() => void main.sweep().catch(() => {}), CALM);
    } else this.main = source;
    if (before !== source) before?.close();
    const look = { ...this.state.look, of: lookOf(lanes) };
    const isSame = look.of === this.state.look.of;
    this.set({ look: isSame ? look : { ...UNTOUCHED, of: look.of }, missing });
    this.setBare(false);
  }

  /** Takes the filters away for a look, or brings them back. */
  setBare(bare: boolean): void {
    const { main, source } = this;
    if (!main || !source) return;
    const { copy } = this.state;
    if (copy && copy !== main && copy !== source) copy.close();
    let shown = main;
    if (bare && main instanceof Lanes) {
      shown = Lanes.of(source, main.planned, this.workshop, { isBare: true });
      shown.onLoad = this.wake;
      (shown as Lanes).setBeats(this.segments);
    }
    this.set({
      bare: shown !== main,
      copy: shown,
      lanes: lanesOf(shown.channels, this.state.look),
    });
  }
  get isFiltered(): boolean {
    const own = (l: ProjectLane) => l.high_pass || l.low_pass || l.notch;
    return this.main instanceof Lanes && this.main.planned.some((p) => !p.problem && own(p.lane));
  }

  setByClock(byClock: boolean): void {
    if (byClock) localStorage.removeItem(ELAPSED);
    else localStorage.setItem(ELAPSED, "1");
    if (this.source) this.scale = new Scale(this.source.axis, byClock);
    this.set({ byClock });
  }

  get state(): PlotState {
    return this.store.getState();
  }
  set(part: Partial<PlotState>): void {
    this.store.setState(part);
    this.wake();
  }
  get copy(): Copy | null {
    return this.state.copy;
  }
  get duration(): number {
    return this.copy?.length ?? 0;
  }
  get segments(): Segment[] {
    return segmentsOf(this.session.state.labels);
  }
  private get readOnly(): boolean {
    return this.session.state.readOnly;
  }
  /** Something is half done, or waits for a decision. */
  get isBusy(): boolean {
    const { draft, found, searching, naming, ruling } = this.state;
    return ruling || [draft, found, searching, naming].some((one) => one !== null);
  }

  /** When something is, as lists and the bar say it: with the day where a recording is so long. */
  timeOf(ms: number, step = this.scale.axis.ms! / 100): string {
    const { scale } = this;
    const isLong = scale.axis.kind === "date" && this.duration > 86_400_000;
    return isLong ? scale.onDay(ms, step) : scale.at(ms, step);
  }

  // --- Frames and the view -------------------------------------------------------------------

  /** Told in every frame in which something may have changed. */
  onFrame(listener: () => void): () => void {
    this.listeners.add(listener);
    this.wake();
    return () => this.listeners.delete(listener);
  }

  readonly wake = (): void => {
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      for (const listener of this.listeners) listener();
    });
  };

  /** Milliseconds between the samples of a clock, on average when that varies. */
  private spacing({ step, count }: Clock): number {
    return step ?? this.duration / Math.max(1, count);
  }
  /** The clock with the most samples, of some channels or of all. */
  finest(channels?: readonly number[]): Clock {
    const { clocks, channels: all } = this.copy!;
    const measured = (some: readonly number[]) => some.filter((i) => !all[i]!.isRough);
    const own = measured(channels ?? []);
    const some = own.length ? own : measured(all.map((_, i) => i));
    const used = some.length ? some.map((i) => clocks[all[i]!.clock]!) : clocks;
    return used.reduce((best, c) => (c.count > best.count ? c : best));
  }

  /** The first view: all of it, or of a fast signal such as an ECG as much as one can read. */
  private openView(): void {
    const { copy, width } = this;
    if (!copy) return;
    const clock = this.finest();
    const before = spans.get(this.session.state.workspace.project.id);
    const isFast = this.scale.isTime && this.spacing(clock) < 1000 / WAVES;
    const span = before ?? this.parts?.opening;
    this.show(0, span ? width / span : isFast ? 1 / (FEW * this.spacing(clock)) : 0);
    if (!width) return;
    const at = resumeAt(this.session);
    if (this.parts) this.parts.mark(this.parts.at(at));
    else this.seek(at);
    if (this.first) this.study(this.first);
  }

  /** Shows the recording from a time on, as far as there is any. */
  show(from: number, scale: number): void {
    if (!this.width || !this.duration) return;
    const { parts, width } = this;
    // The last part may end after the recording.
    const all = Math.max(this.duration, parts ? parts.count * parts.length : 0);
    const least = width / all;
    const closest = Math.max(least, CLOSEST / this.spacing(this.finest()));
    const next = Math.max(least, Math.min(closest, scale));
    const latest = all - width / next;
    this.wanted = { from: Math.max(0, Math.min(latest, from)), scale: next };
    // At the size of paper a second is always as wide, and parts end where they do.
    const isPaper = this.state.paper && Math.abs(next / PAPER - 1) < 1e-6;
    if (this.state.paper && !isPaper) this.set({ paper: false });
    this.view = parts && !isPaper ? parts.whole(this.wanted.from, next, width) : this.wanted;
    const { id } = this.session.state.workspace.project;
    if (next > least * 1.01) spans.set(id, this.span);
    else spans.delete(id);
    this.session.activity.touch();
    this.wake();
  }

  resize(width: number): void {
    const { width: before, view } = this;
    this.width = width;
    if (!this.copy) return;
    if (!before || !view.scale) return this.openView();
    // As many parts as before, also when the instructions beside them are closed.
    const isInParts = this.parts && !this.state.paper;
    this.show(view.from, isInParts ? (view.scale * width) / before : view.scale);
  }

  get span(): number {
    return this.width / this.view.scale;
  }
  get shown(): Range {
    return { start: this.view.from, end: this.view.from + this.span };
  }

  /** Moves along by pixels. */
  scroll(by: number): void {
    const { from, scale } = this.wanted;
    this.show(from + by / scale, scale);
  }

  /** Zooms around a time that stays where it is: under the pointer, or the cursor. */
  zoom(by: number, around?: number): void {
    const { from, scale } = this.wanted;
    const { now } = this;
    const span = this.width / scale;
    const fixed = around ?? (now >= from && now <= from + span ? now : from + span / 2);
    const before = scale;
    this.show(from, scale * by);
    const { scale: next } = this.wanted;
    this.show(fixed - ((fixed - from) * before) / next, next);
  }

  showAll(): void {
    this.show(0, 0);
  }

  showSelection(): void {
    const { selected } = this;
    if (!selected.length) return;
    const start = selected[0]!.start;
    const end = Math.max(...selected.map((s) => s.end));
    // A moment has no width, so what is around it is shown as close as it was.
    if (end - start < 1e-3) return this.show(start - this.span / 2, this.view.scale);
    this.show(start - (end - start) * 0.15, this.width / ((end - start) * 1.3));
  }

  /** Puts the cursor where a label begins, and zooms to it when it is too small to see. */
  lookAt(id: string): void {
    const segment = this.segments.find((s) => s.id === id);
    if (!segment) return;
    const { start, end } = segment;
    this.now = start;
    if (end > start && (end - start) * this.view.scale < SEEN) this.showSelection();
    else this.reveal(segment);
    this.wake();
  }

  /** Shows a part large enough to judge it, with what is around it. */
  study(range: Range): void {
    if (!this.view.scale) {
      this.first = range;
      return;
    }
    this.now = range.start;
    const { from, scale } = viewOn(range, this.view, this.width, SEEN);
    this.show(from, scale);
  }

  /** Moves a part of the recording into sight when it is not. */
  reveal({ start, end }: Range): void {
    const { from, scale } = this.view;
    const { span } = this;
    if (start >= from && (end <= from + span || start <= from + span * 0.5)) return;
    this.show(start - span * 0.15, scale);
  }

  page(by: 1 | -1): void {
    const { parts } = this;
    if (parts) {
      this.show(this.view.from + by * this.span, this.view.scale);
      return parts.mark(parts.at(this.view.from));
    }
    this.show(this.view.from + by * this.span * 0.9, this.view.scale);
    this.now = Math.max(this.view.from, Math.min(this.view.from + this.span, this.now));
  }

  seek(ms: number): void {
    this.now = Math.max(0, Math.min(this.duration, ms));
    this.reveal({ start: this.now, end: this.now });
    this.wake();
  }

  /** Brings a time into the middle, with the part that it is in. */
  goTo(ms: number): void {
    this.session.select([]);
    this.show(ms - this.span / 2, this.view.scale);
    if (this.parts) this.parts.mark(this.parts.at(ms));
    this.now = ms;
    this.wake();
  }

  /** Moves the cursor a little of what is shown, or by samples. It begins where people look. */
  skip(by: number, unit: "view" | "sample"): void {
    const { from } = this.view;
    const now = Math.max(from, Math.min(from + this.span, this.now));
    this.seek(unit === "view" ? now + (by * this.span) / 20 : this.stepped(now, by));
  }

  // --- Channels ------------------------------------------------------------------------------

  private arrange(look: Look): void {
    const { of } = this.state.look;
    const next = { ...look, of };
    rememberLook(this.session.state.workspace.project.id, next);
    this.set({ look: next, lanes: lanesOf(this.copy!.channels, next) });
  }
  change(lane: number, change: Change): void {
    this.arrange(changed(this.copy!.channels, this.state.look, lane, change));
  }
  hide(channels: number[], hide: boolean): void {
    const names = channels.map((i) => this.copy!.channels[i]!.name);
    const next = withHidden(this.state.look, names, hide);
    if (lanesOf(this.copy!.channels, next).length) this.arrange(next);
  }
  resetLook(): void {
    this.arrange(UNTOUCHED);
  }
  /** Lets every channel fill its height with what is in view, or with all it ever measured. */
  fit(extent: Extent): void {
    let { look } = this.state;
    this.state.lanes.forEach((_, i) => {
      look = changed(this.copy!.channels, look, i, { do: "extent", extent });
    });
    this.arrange(look);
  }
  get isFitted(): boolean {
    return this.state.lanes.every((l) => l.extent === "view");
  }

  private lit: { for: Copy | null; by: Map<string, ReadonlySet<number>> } = {
    for: null,
    by: new Map(),
  };
  /**
   * Which lines a label with these channels lies on: those made of nothing else, or when there is
   * none, those that show one of them.
   */
  litBy(names: readonly string[]): ReadonlySet<number> {
    const { channels } = this.copy!;
    if (this.lit.for !== this.copy) this.lit = { for: this.copy, by: new Map() };
    const key = names.join("|");
    let found = this.lit.by.get(key);
    if (!found) {
      const has = (name: string | undefined) => name !== undefined && names.includes(name);
      const some = (test: (own: string[]) => boolean) =>
        channels.flatMap((c, i) => (test(sourcesOf(c)) ? [i] : []));
      const all = some((own) => own.length > 0 && own.every(has));
      found = new Set(all.length ? all : some((own) => has(own[0])));
      this.lit.by.set(key, found);
    }
    return found;
  }

  /** What a new label is about: nothing for all channels. */
  private get about(): string[] | null {
    const { alone, lanes } = this.state;
    const lane = alone ? lanes[Math.min(this.lane, lanes.length - 1)] : undefined;
    if (!lane || lanes.length === 1) return null;
    const names = this.namesIn(lane);
    return names.length ? names : null;
  }
  /** The channels of the recording that a lane is made of. */
  namesIn(lane: Lane): string[] {
    const all = lane.channels.flatMap((i) => sourcesOf(this.copy!.channels[i]!));
    return [...new Set(all)];
  }

  /** The samples next to a time, on the channels that are pointed at. */
  private get clock(): Clock {
    const { lanes } = this.state;
    return this.finest(lanes[Math.min(this.lane, lanes.length - 1)]?.channels);
  }

  /** The sample closest to a time, where every edge lies. */
  sampleAt(ms: number): number {
    return this.copy ? exact(this.copy.nearest(this.clock, ms)) : ms;
  }

  /** So many samples later or earlier. */
  stepped(ms: number, by: number): number {
    const { clock, copy } = this;
    if (!copy) return ms;
    if (clock.step !== null) return this.sampleAt(this.sampleAt(ms) + by * clock.step);
    const [index] = copy.range(clock, 0, ms - 5e-4, ms - 5e-4);
    const next = Math.max(0, Math.min(clock.count - 1, index + by));
    return exact(copy.timeAt(clock, next) ?? copy.nearest(clock, ms + by * this.spacing(clock)));
  }

  /**
   * Where a beat or a knock is marked: the tip that somebody points at. They may point anywhere
   * between it and the average of the line, so a click at the foot of a beat marks its tip as well.
   * Bends that are small beside others in reach are noise, and of two tips that are about as close
   * the larger one is meant.
   *
   * @param below How many pixels below the pointer a value is drawn.
   */
  peakNear(ms: number, reach: number, below: (value: number) => number): number {
    const { copy } = this;
    const channel = this.state.lanes[this.lane]?.channels[0];
    if (!copy || channel === undefined) return ms;
    const { clock: n } = copy.channels[channel]!;
    const clock = copy.clocks[n]!;
    const [a, b] = copy.range(clock, 0, ms - reach, ms + reach);
    const wide: [number, number] = [a - 2 * (b - a), b + 2 * (b - a)];
    const blocks = b - a < 20_000 ? copy.there(clock, 0, ...wide) : null;
    if (!blocks) return this.sampleAt(ms);
    const member = clock.members.indexOf(channel);
    let [sum, some] = [0, 0];
    const each = (from: number, to: number, look: (i: number, value: number) => void) => {
      for (const { first, count, values } of blocks)
        for (let i = Math.max(first, from); i < Math.min(first + count, to); i++) {
          const value = values[member]![i - first]!;
          if (!Number.isNaN(value)) look(i, value);
        }
    };
    each(...wide, (_, v) => {
      sum += v;
      some++;
    });
    const line: number[] = []; // from the sample before the first one
    each(a - 1, b + 1, (i, v) => {
      line[i - a + 1] = v;
    });
    const average = sum / some;
    const foot = below(average);
    const turns: { at: number; height: number; apart: number }[] = [];
    each(a, b, (i, v) => {
      const [before, after] = [v - line[i - a]!, line[i - a + 2]! - v];
      if (!(before * after <= 0) || before === after) return;
      const at = copy.timeAt(clock, i) ?? ms;
      const tip = below(v);
      const beside = foot * tip < 0 ? 0 : Math.min(Math.abs(foot), Math.abs(tip));
      const apart = Math.hypot((at - ms) * this.view.scale, beside);
      turns.push({ at, height: Math.abs(v - average), apart });
    });
    turns.sort((one, other) => other.height - one.height);
    const tips = turns.filter((t) => t.height >= turns[0]!.height / 4);
    const closest = tips.reduce((least, t) => Math.min(least, t.apart), Number.POSITIVE_INFINITY);
    return exact(tips.find((t) => t.apart <= closest + AIM)?.at ?? this.sampleAt(ms));
  }

  // --- Measuring -----------------------------------------------------------------------------

  /** Takes the calipers, or puts them away. */
  toggleCaliper(): void {
    this.set({ caliper: this.state.caliper ? null : { ends: [], lane: 0 } });
  }
  /** Sets the next end of the calipers. False when both are set. */
  measure(ms: number): boolean {
    const { caliper } = this.state;
    if (!caliper || caliper.ends.length === 2) return false;
    const lane = caliper.ends.length ? caliper.lane : this.lane;
    this.set({ caliper: { ends: [...caliper.ends, ms].sort((a, b) => a - b), lane } });
    return true;
  }
  /** Moves the calipers on by their own width. */
  walk(by: 1 | -1): void {
    const { caliper } = this.state;
    const [a, b] = caliper?.ends ?? [];
    if (!caliper || a === undefined || b === undefined) return;
    const far = by * (b - a);
    if (a + far < 0 || b + far > this.duration) return;
    this.set({ caliper: { ...caliper, ends: [a + far, b + far] } });
    this.reveal({ start: a + far, end: b + far });
  }
  /** What the calipers say, as far as the second end is set or the pointer is there. */
  get measured() {
    const { caliper } = this.state;
    return caliper && this.copy ? caliperOf(caliper, this) : null;
  }

  /** Shows an ECG as large as it is printed, or as it was. */
  togglePaper(): void {
    const { paper } = this.state;
    if (!this.scale.isTime) return;
    this.set({ paper: !paper });
    const middle = this.now >= this.view.from && this.now <= this.shown.end ? this.now : null;
    const scale = paper ? this.beforePaper : PAPER;
    this.beforePaper = this.view.scale;
    this.show(middle === null ? this.view.from : middle - this.width / scale / 2, scale);
  }
  private beforePaper = 0;

  // --- Finding the way -----------------------------------------------------------------------

  get selected(): Segment[] {
    const { selected } = this.session.state;
    return selected.size ? this.segments.filter((s) => selected.has(s.id)) : [];
  }

  selectAll(): void {
    const { hidden } = this.session.state;
    const shown = this.segments.filter((s) => !hidden.has(s.id) && !hidden.has(s.label.class_id));
    this.session.select(shown.map((s) => s.id));
  }

  private selectionChanged(): void {
    const [segment, more] = this.selected;
    if (this.parts && segment && !more && this.isInParts(segment.label.class_id)) {
      this.parts.markOver(segment);
      this.session.setDrawing(true); // a class is for the parts of it that are marked
    } else if (segment && !more && this.view.scale)
      if (!this.parts || !this.isInView({ range: segment }))
        // The part that is marked stays in view when an event begins before it.
        this.reveal(segment);
    this.wake();
  }

  private neighbor(step: 1 | -1): Segment | undefined {
    const { segments, now } = this;
    const selected = this.selected.at(step > 0 ? -1 : 0);
    if (selected) return segments[segments.indexOf(selected) + step];
    return step > 0 ? segments.find((s) => s.end > now) : segments.findLast((s) => s.start < now);
  }

  /** To the label after or before the selected one, or else the cursor. */
  go(step: 1 | -1): void {
    const next = this.neighbor(step);
    if (!next) return;
    this.session.select([next.id]);
    this.now = next.start;
    this.wake();
  }

  /** Parts of the same length are marked: the cursor stands where they begin. */
  marked(range: Range): void {
    this.now = Math.min(this.duration, range.start);
    this.reveal({ start: range.start + 1, end: range.end - 1 });
    this.wake();
  }

  /** Parts without any label. Where only moments are marked there are none. */
  get unlabeled(): Range[] {
    if (this.parts) return this.duration ? this.parts.unlabeled : [];
    if (!this.duration || this.classes.every((c) => c.moments)) return [];
    const stretches = this.segments.filter((s) => s.end > s.start);
    const least = Math.max(this.spacing(this.finest()) * 1.5, this.duration / 2000);
    return uncovered([{ start: 0, end: this.duration }], stretches, least);
  }

  goToUnlabeled(): void {
    if (this.parts) {
      this.session.select([]);
      return this.parts.next();
    }
    const parts = this.unlabeled;
    const next = parts.find((p) => p.start > this.now + 1e-3) ?? parts[0];
    if (!next) return;
    this.session.select([]);
    this.now = next.start;
    this.reveal(next);
    this.wake();
  }

  // --- Marking -------------------------------------------------------------------------------

  get activeClass(): string | undefined {
    const { activeClass } = this.session.state;
    return (this.classes.find((c) => c.id === activeClass) ?? this.classes[0])?.id;
  }
  isMoment(classId = this.activeClass): boolean {
    return !!this.classes.find((c) => c.id === classId)?.moments;
  }
  isInParts(classId: string): boolean {
    return this.inWhole.has(classId);
  }
  /** Set while a drag marks whole parts, and not a moment or something in between. */
  get inParts(): Parts | null {
    return this.activeClass && this.isInParts(this.activeClass) ? this.parts : null;
  }

  /** Where a key marks something: at the pointer beside parts, whose cursor stands at their start. */
  private get here(): number {
    return (this.parts && this.pointer) ?? this.now;
  }
  /** What lies there: a peak, another edge or a sample. The canvas knows. */
  snapped: (ms: number) => number = (ms) => this.sampleAt(ms);

  /**
   * A class was chosen beside parts. One for parts is for what is marked, and the next part follows.
   * Others begin under the pointer, and the same key or a click ends them there.
   */
  private picked(classId: string, isGiven: boolean): void {
    if (isGiven || this.readOnly) return;
    if (this.isInParts(classId)) return this.parts!.label(classId);
    if (this.pointer === null) return;
    const at = this.snapped(this.pointer);
    if (this.isMoment(classId)) return void this.add({ start: at, end: at }, classId);
    const { draft, draftClass } = this.state;
    if (draft !== null) this.endAt(at);
    else this.session.select([]);
    if (draft === null || draftClass !== classId) this.set({ draft: at, draftClass: classId });
  }

  /** Ends the open segment there. */
  endAt(at: number): void {
    const { draft, draftClass } = this.state;
    if (draft === null) return;
    this.setDraft(null);
    const range = { start: Math.min(draft, at), end: Math.max(draft, at) };
    this.add(range, draftClass ?? undefined);
  }

  private dataOf({ start, end }: Range, channels = this.about): SegmentLabel["data"] {
    return {
      start_ms: exact(Math.max(0, start)),
      end_ms: exact(Math.min(this.duration, end)),
      ...(channels && { channels }),
    };
  }

  add(range: Range, classId = this.activeClass): Segment | null {
    if (!classId || this.readOnly) return null;
    const isMoment = this.isMoment(classId);
    const data = this.dataOf(isMoment ? { start: range.end, end: range.end } : range);
    if (!isMoment && data.end_ms <= data.start_ms) return null;
    const id = this.session.add({ class_id: classId, kind: "segment", data });
    this.session.select([id]);
    return this.segments.find((s) => s.id === id)!;
  }

  /**
   * @param alone Leaves what touches the edge where it is, so that there is a gap between them.
   */
  setTimes(segment: Segment, wanted: Range, merge?: string, alone = false): void {
    const { range, others } = alone
      ? { range: wanted, others: new Map<string, Range>() }
      : withTouching(this, segment, wanted);
    const { start_ms, end_ms } = this.dataOf(range);
    const isMoment = segment.start === segment.end;
    if (isMoment ? end_ms !== start_ms : end_ms <= start_ms) return;
    if (start_ms === segment.start && end_ms === segment.end) return;
    this.session.change((draft) => {
      for (const [id, { start, end }] of [[segment.id, range] as const, ...others]) {
        const label = draft.get(id) as SegmentLabel;
        const times = {
          start_ms: exact(Math.max(0, start)),
          end_ms: exact(Math.min(this.duration, end)),
        };
        draft.put({ ...label, data: { ...label.data, ...times } });
      }
    }, merge);
  }

  /** Says which channels a label is about. All of them is the same as none in particular. */
  setChannels(segment: Segment, channels: string[]): void {
    const { channels: _, ...data } = segment.label.data;
    const all = this.source!.channels.length;
    const some = channels.length && channels.length < all ? { channels } : {};
    this.session.update(segment.id, { data: { ...data, ...some } });
  }

  /** Begins a segment at the cursor, and ends the one that is open. A moment is set at once. */
  mark(): void {
    if (this.readOnly || !this.activeClass) return;
    const at = this.sampleAt(this.here);
    if (this.isMoment()) return void this.add({ start: at, end: at });
    if (this.state.draft !== null) this.end();
    else this.session.select([]);
    this.set({ draft: at, draftClass: this.activeClass });
  }

  /** Ends the open segment at the cursor, or the selected one when none is open. */
  end(): void {
    const { draft } = this.state;
    if (draft === null) return this.moveEdge("end");
    this.endAt(this.sampleAt(this.here));
  }

  setDraft(draft: number | null): void {
    this.set({ draft, draftClass: null });
  }

  /** Moves an edge of the selected segment to the cursor. */
  moveEdge(edge: "start" | "end"): void {
    const [segment, more] = this.selected;
    if (!segment || more) return;
    const at = this.sampleAt(this.now);
    if (segment.start === segment.end) return this.setTimes(segment, { start: at, end: at });
    this.setTimes(segment, { start: segment.start, end: segment.end, [edge]: at });
  }

  /** Moves an edge of the selected segment by samples, or all of a moment. */
  nudge(edge: "start" | "end", by: number): void {
    const [segment, more] = this.selected;
    if (!segment || more) return;
    const at = this.stepped(segment[edge], by);
    const range = { start: segment.start, end: segment.end, [edge]: at };
    const merge = `nudge:${segment.id}:${edge}`;
    this.setTimes(segment, segment.start === segment.end ? { start: at, end: at } : range, merge);
  }

  /** Labels the part at the cursor that has no label, from the one before to the one after. */
  fill(): void {
    if (this.isMoment()) return this.mark();
    const part = this.unlabeled.find((p) => p.start <= this.now + 1e-3 && p.end > this.now);
    if (part) this.add(part);
  }

  /** Whether the cursor is in something that is selected, and can divide it. */
  get canSplit(): boolean {
    return this.selected.some((s) => s.start < this.now && this.now < s.end);
  }
  /** Divides the segment at the cursor. */
  split(): void {
    const { now } = this;
    const isIn = (s: Segment) => s.start < now && now < s.end;
    const segment = this.selected.find(isIn) ?? this.segments.find(isIn);
    const at = this.sampleAt(now);
    if (!segment || at <= segment.start || at >= segment.end || this.readOnly) return;
    const { label } = segment;
    const id = newId();
    this.session.change((draft) => {
      draft.put({ ...label, data: { ...label.data, end_ms: at } });
      const data = { ...label.data, start_ms: at };
      draft.put({ ...label, id, data, edited: label.source !== "human" });
    });
    this.session.select([id]);
  }

  /** What would become one: the selected segments, or the selected one and the next of its class. */
  get joined(): Segment[] {
    const { selected, segments } = this;
    const [one, more] = selected;
    if (!one) return [];
    const next = segments.find(
      (s) => s.start >= one.end && s.label.class_id === one.label.class_id,
    );
    const all = more ? selected : next && next !== one ? [one, next] : [];
    return all.length < 2 || all.some((s) => s.start === s.end) ? [] : all;
  }
  join(): void {
    const all = this.joined;
    const [one] = all;
    if (!one) return;
    const text = all.find((s) => s.text)?.text;
    const data = {
      ...one.label.data,
      ...(text && { text }),
      start_ms: Math.min(...all.map((s) => s.start)),
      end_ms: Math.max(...all.map((s) => s.end)),
    };
    this.session.merge(
      all.map((s) => s.id),
      { kind: "segment", data },
    );
  }

  remove(): void {
    const { selected } = this;
    if (!selected.length && this.parts) return this.parts.clear();
    if (!selected.length || this.readOnly) return;
    this.session.remove(selected.map((s) => s.id));
  }

  /** What others have marked, while somebody compares with it. */
  compared(): { name: string; segments: Segment[] } | null {
    const { ghosts, ghostsOf: name } = this.session.state;
    if (!ghosts.length) return null;
    return { name, segments: segmentsIn(ghosts as SegmentLabel[]) };
  }

  // --- Finding the rest ----------------------------------------------------------------------

  /** Looks for everything that looks like the selected label, on its channels or all that show. */
  async findRest(): Promise<void> {
    const [segment, more] = this.selected;
    const { copy } = this;
    if (!copy || this.readOnly) return;
    if (!segment || more) return void toast("Select one label first, to find what looks like it");
    const about = channelsOf(segment.label);
    const shown = this.state.lanes.flatMap((l) => l.channels);
    const lit = about && this.litBy(about);
    const wanted = lit ? copy.channels.flatMap((_, i) => (lit.has(i) ? [i] : [])) : shown;
    const clock = this.finest(wanted);
    // Lanes of a project have a clock each, which goes on in the same steps.
    const channels = wanted
      .filter((i) => {
        const { step, count: n } = copy.clocks[copy.channels[i]!.clock]!;
        return step === clock.step && n === clock.count;
      })
      .slice(0, SEARCHED);
    const isMoment = segment.start === segment.end;
    const samples = (segment.end - segment.start) / this.spacing(clock);
    let level = 0;
    // Long patterns are compared in the overview, where they have fewer samples.
    while (level < clock.coarsest && samples / REDUCED ** level > PATTERN[1]) level++;
    await this.search(async (signal, tell) => {
      const clocks = [...new Set(channels.map((i) => copy.channels[i]!.clock))];
      const values: Float32Array[] = [];
      for (const [i, n] of clocks.entries()) {
        const own = channels.filter((c) => copy.channels[c]!.clock === n);
        const say = (p: number) => tell((i + p) / clocks.length / 2);
        values.push(...(await copy.all(own, level, say, signal)));
      }
      const times = await copy.times(clock, level);
      const size = REDUCED ** level;
      const timeOf = (i: number) =>
        times ? (times[i] ?? copy.length) : Math.min(copy.length, i * size * clock.step!);
      const indexOf = (ms: number) => {
        if (!times) return Math.round(ms / clock.step! / size);
        let i = 0;
        for (let step = times.length; step >= 1; step /= 2) {
          const next = i + Math.floor(step);
          if (next < times.length && times[next]! <= ms + 5e-4) i = next;
        }
        return i;
      };
      const from = indexOf(segment.start);
      const to = isMoment ? from : Math.max(from + 1, indexOf(segment.end));
      const { at, likely } = await askWorker(
        { channels: values, from, to },
        (p) => tell(0.5 + p / 2),
        signal,
      );
      const places: Range[] = [];
      let taken = 0;
      let labeled = 0;
      const isKnown = this.known(segment);
      at.forEach((i, n) => {
        const start = exact(timeOf(i));
        const range = { start, end: isMoment ? start : exact(timeOf(i + to - from)) };
        if (isKnown(range)) {
          if (n < likely) labeled++;
          return;
        }
        if (places.length >= MOST) return;
        places.push(range);
        if (n < likely) taken = places.length;
      });
      const { class_id: classId } = segment.label;
      const areLabeled = labeled > 1; // one of them is the label itself
      const without = new Set<number>();
      return { classId, channels: about, places, taken, without, isSorted: true, areLabeled };
    });
  }

  /** Proposes a label wherever a channel stays above or below a value. */
  async findWhere(rule: Rule): Promise<void> {
    const { copy, activeClass } = this;
    if (!copy || !activeClass || this.readOnly) return;
    await this.search(async (signal, tell) => {
      const ranges = await where(copy, rule, tell, signal);
      const isMoment = this.isMoment(activeClass);
      const places = ranges
        .slice(0, MOST)
        .map(({ start, end }) => ({ start: exact(start), end: exact(isMoment ? start : end) }));
      const channels = this.state.alone ? sourcesOf(copy.channels[rule.channel]!) : null;
      const taken = places.length;
      return { classId: activeClass, channels, places, taken, without: new Set(), isSorted: false };
    });
  }

  private async search(
    run: (signal: AbortSignal, tell: (share: number) => void) => Promise<Found>,
  ): Promise<void> {
    this.stop.abort();
    this.stop = new AbortController();
    const { signal } = this.stop;
    this.set({ found: null, searching: 0 });
    let told = 0;
    try {
      const found = await run(signal, (share) => {
        if (share - told < 0.02) return;
        told = share;
        if (!signal.aborted) this.set({ searching: share });
      });
      if (signal.aborted) return;
      this.set({ found, searching: null });
      const [first] = this.proposed;
      if (first && !this.proposed.some((p) => this.isInView(p))) this.reveal(first.range);
    } catch (error) {
      if (signal.aborted) return;
      this.set({ searching: null });
      throw error;
    }
  }

  private isInView({ range }: { range: Range }): boolean {
    const { from } = this.view;
    return range.end >= from && range.start <= from + this.span;
  }

  /** Tells whether something is labeled there: with the class that is searched, or as a moment. */
  private known(source: Segment): (range: Range) => boolean {
    const { segments, duration } = this;
    const isMoment = source.start === source.end;
    const near = isMoment ? 60 : 0; // no two beats of a heart are closer
    const spacing = this.spacing(this.finest());
    const reach = isMoment ? Math.min(near, 24 * spacing) : 0;
    const starts = segments.map((s) => s.start);
    const longest = Math.max(0, ...segments.map((s) => s.end - s.start));
    return ({ start, end }) => {
      let i = lowerBound(starts, start - longest - reach);
      for (; i < segments.length && starts[i]! <= Math.min(duration, end + reach); i++) {
        const s = segments[i]!;
        if (isMoment) {
          if (s.start === s.end && Math.abs(s.start - start) <= reach) return true;
        } else if (s.label.class_id === source.label.class_id) {
          const shared = Math.min(end, s.end) - Math.max(start, s.start);
          if (shared > 0.3 * (end - start)) return true;
        }
      }
      return false;
    };
  }

  private listed: { for: Found | null; all: { at: number; range: Range }[] } = {
    for: null,
    all: [],
  };
  /** The places that would become labels now, with their numbers. */
  get proposed(): { at: number; range: Range }[] {
    const { found } = this.state;
    if (this.listed.for !== found)
      this.listed = {
        for: found,
        all: found
          ? found.places
              .slice(0, found.taken)
              .map((range, at) => ({ at, range }))
              .filter(({ at }) => !found.without.has(at))
              .sort((a, b) => a.range.start - b.range.start)
          : [],
      };
    return this.listed.all;
  }

  take(taken: number): void {
    const { found } = this.state;
    if (found) this.set({ found: { ...found, taken } });
  }
  leaveOut(at: number): void {
    const { found } = this.state;
    if (found) this.set({ found: { ...found, without: new Set([...found.without, at]) } });
  }
  /** To the next proposal after the cursor, to look at a few before they are kept. */
  goToProposal(step: 1 | -1): void {
    const { proposed, now } = this;
    const next =
      step > 0
        ? (proposed.find((p) => p.range.start > now + 1e-3) ?? proposed[0])
        : (proposed.findLast((p) => p.range.start < now - 1e-3) ?? proposed.at(-1));
    if (!next) return;
    this.now = next.range.start;
    this.reveal(next.range);
    this.wake();
  }

  dismiss(): void {
    this.stop.abort();
    this.set({ found: null, searching: null });
  }

  /** Makes labels of everything that is proposed, in one step to undo. */
  keep(): void {
    const { found } = this.state;
    const { proposed } = this;
    if (!found || !proposed.length) return;
    const isMoment = this.isMoment(found.classId);
    this.session.change((draft) => {
      for (const { range } of proposed) {
        const data = this.dataOf(
          isMoment ? { start: range.start, end: range.start } : range,
          found.channels,
        );
        if (!isMoment && data.end_ms <= data.start_ms) continue;
        draft.put({
          id: newId(),
          class_id: found.classId,
          kind: "segment",
          data,
          attributes: {},
          source: "human",
          confidence: null,
          edited: false,
        } as Label);
      }
    });
    this.set({ found: null });
  }
}

function lowerBound(sorted: readonly number[], value: number): number {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function askWorker(
  search: Search,
  onProgress: (share: number) => void,
  signal: AbortSignal,
): Promise<Extract<Answer, { matches: unknown }>["matches"]> {
  const worker = new Worker(new URL("./alike.worker.ts", import.meta.url), { type: "module" });
  return new Promise<Extract<Answer, { matches: unknown }>["matches"]>((done, fail) => {
    worker.onmessage = ({ data }: MessageEvent<Answer>) => {
      if ("progress" in data) onProgress(data.progress);
      else if ("matches" in data) done(data.matches);
      else fail(new Error(data.error));
    };
    worker.onerror = (event) => fail(new Error(event.message));
    signal.addEventListener("abort", () => fail(signal.reason));
    worker.postMessage(
      search,
      search.channels.map((c) => c.buffer),
    );
  }).finally(() => worker.terminate());
}
