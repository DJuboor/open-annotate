/**
 * Everything that people do to a recording: playing it, finding their way in it, and marking who
 * speaks when. The drawing, the transcript, the buttons and the keys all call these methods.
 */
import { createStore } from "zustand/vanilla";
import { numberedClasses } from "@/lib/labels";
import { toast } from "@/ui";
import type { EditorSession } from "../session";
import { isSuggestion, newId, type ObjectClass } from "../types";
import {
  Axis,
  type Look,
  likelyPreset,
  PRESETS,
  type Preset,
  type PresetId,
  presetOf,
} from "./look";
import { Parts } from "./parts";
import { Peaks } from "./peaks";
import { Player, shiftsPitch } from "./player";
import { openSound, type Sound, Stream } from "./samples";
import {
  type Area,
  type Band,
  joinTexts,
  nextWord,
  type Range,
  resumeAt,
  type Segment,
  type SegmentLabel,
  sameTimes,
  sameVoices,
  segmentsIn,
  segmentsOf,
  splitText,
  tagsIn,
  uncovered,
  wordAt,
} from "./segments";
import { gapAt, isUnsure, type Placed, placedIn, type Word, within, wordsFor } from "./words";

const OPENING = 30_000; // ms of a long recording that are in sight at first
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
// Bats are heard ten times slower, and whales ten times faster.
const ALL_RATES = [0.05, 0.1, 0.25, ...RATES, 5, 10, 20];
export const SHORTEST = 1; // ms, of a segment
const REACH = 200; // edges set while listening move this far to where sound begins or ends
const CLOSEST = 20; // pixels per ms, and for sounds that browsers cannot play:
const CLOSEST_HIGH = 100;
const LIKELY_RATE = 48_000; // until it is known
const PIECE = 200; // shorter sounds without a label are not worth going to
const REACTION = 400; // ms between a word and the moment in which somebody knows it is wrong
const BEFORE = 400; // ms that are heard again after a correction
const RATE = "oa-audio-rate";
/** The lane of what somebody says, as long as nobody said who that is. */
const NOBODY: ObjectClass = { id: "", name: "Who speaks?", color: "#8a8f98", kinds: ["segment"] };

/** A sound without a label, and on which channel, when each is looked at by itself. */
export interface Piece extends Range {
  channel?: number;
}

export interface TapeState {
  playing: boolean;
  rate: number;
  loop: boolean;
  snap: boolean;
  spectrum: boolean;
  look: Look;
  /** How high somebody made the spectrogram, in pixels. */
  tall: number | null;
  /** So much is in sight that the spectrogram of it would take too long. */
  tooFar: boolean;
  /** Height of the spectrogram on screen. */
  tallNow: number;
  /** Only the frequencies of the selected box are heard. */
  bandOnly: boolean;
  sound: "loading" | "ready" | "failed";
  /** null when the server has no waveform. */
  peaks: Peaks | null | "loading";
  /** The waveform of each channel, when they differ, such as a microphone for each person. */
  channels: readonly Peaks[];
  /** The one channel that is heard; null for all together. */
  channel: number | null;
  samples: Sound | "none" | "loading" | "failed";
  /** Where the segment begins that somebody started while listening. */
  draft: number | null;
  /** The segment under the playhead; the one that began last when there are several. */
  sounding: string | null;
  /** Asks the text of a segment to take the focus. */
  focus: { id: string; caret: number; until?: number } | null;
  /** Classes whose segments get a text. */
  written: ReadonlySet<string>;
}

/** The part of the recording that is on screen. */
export interface TapeView {
  from: number;
  /** Pixels per ms. */
  scale: number;
}

export class Tape {
  readonly store = createStore<TapeState>()(() => ({
    playing: false,
    rate: 1,
    loop: false,
    snap: true,
    spectrum: false,
    look: PRESETS.all.look,
    tall: null,
    tooFar: false,
    tallNow: 0,
    bandOnly: false,
    sound: "loading",
    peaks: "loading",
    channels: [],
    channel: null,
    samples: "none",
    draft: null,
    sounding: null,
    focus: null,
    written: new Set<string>(),
  }));
  readonly player: Player;
  readonly classes: readonly ObjectClass[];
  /** Whether segments are marked in it, or it is only heard to answer questions. */
  get isMarked(): boolean {
    return this.classes.length > 0;
  }
  /** The headings of classes that only tell people apart. */
  readonly numbered: ReadonlyMap<string, string>;
  /** What the project writes for sounds that are no words, such as [laughter]. */
  readonly tags: readonly string[];
  duration: number;
  view: TapeView = { from: 0, scale: 0 };
  /** Where somebody moved and zoomed to. With parts of a fixed length the view is of whole ones. */
  private wanted: TapeView = this.view;
  /** Set when segments are parts of the same length. */
  readonly parts: Parts | null = null;
  /** Width of the drawing in pixels. */
  width = 0;

  private readonly listeners = new Set<(now: number) => void>();
  private readonly stop = new AbortController();
  private readonly forget: () => void;
  private frame = 0;
  private touched = 0;
  private inSight = true;
  /** What a segment said when somebody began to type in it, to tell which of its words stay. */
  private typed: { now: SegmentLabel; before: { text: string; words: Word[] } } | null = null;
  /** The parts that were marked before these. */
  private lastMarked: Range = { start: 0, end: Number.POSITIVE_INFINITY };
  private left: { segments: Segment[]; for: unknown[]; pieces: Piece[] } | null = null;
  private heardOn: { segments: Segment[]; channels: readonly Peaks[]; by: Map<string, number> } = {
    segments: [],
    channels: [],
    by: new Map(),
  };
  /** Who speaks on a channel, as somebody said before the first segment. */
  private readonly speakers = new Map<number, string>();

  constructor(readonly session: EditorSession) {
    const { item, label_schema, project } = session.state.workspace;
    this.duration = item.duration_ms ?? 0;
    this.classes = (label_schema.classes ?? []).filter((c) => c.kinds.includes("segment"));
    this.numbered = numberedClasses(label_schema);
    this.tags = tagsIn(project.instructions, ...this.classes.map((c) => c.description));
    this.player = new Player(item.url ?? "", {
      change: this.wake,
      ready: () => {
        this.duration ||= Math.round(this.player.duration);
        this.set({ sound: "ready" });
        this.wake();
      },
      failed: () => this.set({ sound: "failed" }),
      sound: async () => this.heardFrom(await this.getSound()),
    });
    this.keeps = `oa-audio-spectrum-${project.id}`;
    const chosen = JSON.parse(localStorage.getItem(this.keeps) ?? "{}") as Chosen;
    this.chosen = chosen;
    this.set({
      spectrum: chosen.spectrum ?? this.hasBoxes,
      look: chosen.look ?? PRESETS[likelyPreset(LIKELY_RATE, this.hasBoxes)].look,
      tall: chosen.tall ?? null,
    });
    this.setRate(chosen.rate ?? (Number(localStorage.getItem(RATE)) || 1));
    if (label_schema.part_ms && this.isMarked) this.parts = new Parts(label_schema.part_ms, this);
    // Dragging always makes the next segment, so what was just made is done.
    session.setDrawing(true);
    const kept = localStorage.getItem(`oa-audio-written-${project.id}`);
    this.set({ written: new Set(kept ? (JSON.parse(kept) as string[]) : this.likelyWritten()) });
    void this.loadPeaks(item.peaks_url ?? null);
    this.forget = session.store.subscribe((now, before) => {
      if (now.selected !== before.selected) this.selectionChanged();
      if (now.activeClass !== before.activeClass) this.classChanged(now.activeClass);
      if (now.labels !== before.labels) this.wake();
    });
  }

  destroy(): void {
    this.forget();
    this.parts?.destroy();
    this.stop.abort();
    cancelAnimationFrame(this.frame);
    this.player.destroy();
    this.session.store.setState({ drawing: false });
  }

  get state(): TapeState {
    return this.store.getState();
  }
  set(part: Partial<TapeState>): void {
    this.store.setState(part);
  }
  get segments(): Segment[] {
    return segmentsOf(this.session.state.labels);
  }
  /** The classes that have a lane, and one more while nobody said who speaks. */
  get lanes(): readonly ObjectClass[] {
    const isOpen = this.segments.some((s) => !s.label.class_id);
    return isOpen ? [NOBODY, ...this.classes] : this.classes;
  }
  get peaks(): Peaks | null {
    const { peaks } = this.state;
    return peaks instanceof Peaks ? peaks : null;
  }

  /** There is room for a spectrogram: it is on, and can be made. */
  get showsSpectrum(): boolean {
    const { spectrum, samples } = this.state;
    return spectrum && samples !== "failed";
  }

  // --- Time and frequency --------------------------------------------------------------------

  /** Whether labels of a class are boxes on the spectrogram. */
  isBox(classId: string | undefined): boolean {
    return !this.parts && !!this.classes.find((c) => c.id === classId)?.bands;
  }
  get hasBoxes(): boolean {
    return this.classes.some((c) => c.bands);
  }
  /** What is on the spectrogram, and not in a lane below it. */
  get onlyBoxes(): boolean {
    return this.hasBoxes && this.classes.every((c) => c.bands);
  }

  /** Where each frequency is at the moment. */
  get axis(): Axis {
    const { look, samples } = this.state;
    const rate = typeof samples === "string" ? LIKELY_RATE : samples.rate;
    const { at } = this;
    if (at?.look !== look || at.rate !== rate)
      this.at = { look, rate, axis: new Axis(look.scale, look.low, look.high, rate / 2) };
    return this.at!.axis;
  }
  private at: { look: Look; rate: number; axis: Axis } | null = null;

  /** Chosen for this project, on this computer. */
  private chosen: Chosen = {};
  private readonly keeps: string;
  private choose(part: Chosen): void {
    this.chosen = { ...this.chosen, ...part };
    localStorage.setItem(this.keeps, JSON.stringify(this.chosen));
  }

  tellTooFar(tooFar: boolean): void {
    if (tooFar !== this.state.tooFar) this.set({ tooFar });
  }

  toggleSpectrum(): void {
    const spectrum = !this.state.spectrum;
    this.set({ spectrum });
    this.choose({ spectrum });
  }

  setLook(part: Partial<Look>): void {
    const look = { ...this.state.look, ...part };
    this.set({ look });
    this.choose({ look });
  }

  /** What suits some sounds, with the speed at which they are heard. */
  choosePreset(id: PresetId): void {
    const { look, speed } = { speed: undefined, ...PRESETS[id] };
    this.setLook(look);
    if (speed || shiftsPitch(this.state.rate)) this.setRate(speed ?? 1);
  }

  setTall(tall: number): void {
    this.set({ tall });
    this.choose({ tall });
  }

  /** The frequencies of a new box for which nobody showed any: those of the last one like it. */
  private likelyBand(classId: string): Band {
    const before = this.segments.filter((s) => s.band && s.label.class_id === classId);
    const { now } = this.player;
    const last = before.findLast((s) => s.start <= now) ?? before[0];
    return last?.band ?? this.axis.band;
  }

  toggleBandOnly(): void {
    const bandOnly = !this.state.bandOnly;
    this.set({ bandOnly });
    this.hearBand();
    const [segment] = this.selected;
    if (bandOnly && segment?.band && !this.player.playing) this.playSelected();
  }

  private hearBand(): void {
    const [segment] = this.selected;
    this.player.band = (this.state.bandOnly && segment?.band) || null;
  }

  /** Moves the lower or upper edge of the selected box by pixels. */
  nudgeBand(edge: "low" | "high", by: number): void {
    const [segment, more] = this.selected;
    if (!segment?.band || more || !this.tallNow) return;
    const { axis } = this;
    const at = axis.frequencyAt(axis.heightOf(segment.band[edge]) + by / this.tallNow);
    const band = { ...segment.band, [edge]: at };
    if (band.high <= band.low) return;
    this.setTimes(segment, { ...rangeOf(segment), band }, `nudge:${segment.id}:${edge}`);
  }
  get tallNow(): number {
    return this.state.tallNow;
  }
  tellTall(tallNow: number): void {
    if (tallNow !== this.state.tallNow) this.set({ tallNow });
  }

  // --- Loading -------------------------------------------------------------------------------

  private async loadPeaks(url: string | null): Promise<void> {
    let peaks: Peaks | null = null;
    let channels: Peaks[] = [];
    try {
      const response = url ? await fetch(url, { signal: this.stop.signal }) : null;
      if (response?.ok) {
        const values = new Int8Array(await response.arrayBuffer());
        ({ together: peaks, channels } = Peaks.read(values, this.duration));
      }
    } catch {
      if (this.stop.signal.aborted) return;
    }
    this.set({ peaks, channels });
    this.wake();
  }

  /** Gets the sound itself when something needs it for the first time. */
  needSamples(): void {
    if (this.state.samples !== "none" || !this.duration) return;
    this.getSound().catch(() => {});
  }

  private opening: Promise<Sound> | null = null;
  private getSound(): Promise<Sound> {
    if (this.opening) return this.opening;
    const { item, task } = this.session.state.workspace;
    const { signal } = this.stop;
    this.set({ samples: "loading" });
    const apart = this.state.channels.length > 0;
    this.opening = openSound(task.id, item.url ?? "", this.duration, apart, signal, this.wake);
    this.opening.then(
      (samples) => {
        const { rate } = samples;
        this.set({ samples });
        const suits = likelyPreset(rate, this.hasBoxes);
        const preset: Preset = PRESETS[(this.chosen.look && presetOf(this.chosen.look)) || suits];
        const { look, speed, opening } = preset;
        const { from, scale } = this.view;
        const isUntouched = from === 0 && Math.abs(this.width / scale - OPENING) < 1;
        if (opening && isUntouched) this.show(0, this.width / Math.min(opening, this.duration));
        if (this.chosen.look) return;
        this.set({ look });
        if (speed && this.chosen.rate === undefined) this.setRate(speed, false);
      },
      () => !signal.aborted && this.set({ samples: "failed" }),
    );
    return this.opening;
  }

  /** The sound of the channel that is heard, or of all together. */
  heardFrom(sound: Sound): Sound {
    const { channel } = this.state;
    if (channel === null) return sound;
    if (!(sound instanceof Stream)) return sound.channels[channel] ?? sound;
    if (this.alone?.channel !== channel) this.alone = { channel, sound: sound.only(channel) };
    return this.alone.sound;
  }
  private alone: { channel: number; sound: Sound } | null = null;

  /** The label schema does not say what gets a transcript, so this looks at names and labels. */
  private likelyWritten(): string[] {
    const { labels, workspace } = this.session.state;
    const all = [...labels.values(), ...workspace.others.flatMap((o) => o.annotations)];
    const texts = new Set(
      all
        .filter((l) => l.kind === "segment" && "text" in l.data && l.data.text)
        .map((l) => l.class_id),
    );
    return this.classes
      .filter(
        (c) =>
          texts.has(c.id) ||
          /speaker|transcri|what is said/i.test(`${c.id} ${c.name} ${c.description ?? ""}`),
      )
      .map((c) => c.id);
  }

  setWritten(classId: string, on: boolean): void {
    const written = new Set(this.state.written);
    if (on) written.add(classId);
    else written.delete(classId);
    this.set({ written });
    const { id } = this.session.state.workspace.project;
    localStorage.setItem(`oa-audio-written-${id}`, JSON.stringify([...written]));
  }

  hasText(segment: Segment): boolean {
    const { class_id } = segment.label;
    return !!segment.text || !class_id || this.state.written.has(class_id);
  }

  // --- Channels ------------------------------------------------------------------------------

  /** Whether a class is somebody who speaks, so that it belongs to one channel. */
  private isVoice(classId: string): boolean {
    return this.numbered.has(classId) || this.state.written.has(classId);
  }

  /** Who says something: the voice that a model heard, whatever it was named, and the class. */
  private voicesOf({ class_id, data }: SegmentLabel): string[] {
    const heard = data.voice == null ? [] : [`voice ${data.voice}`];
    return class_id && (heard.length || this.isVoice(class_id)) ? [...heard, class_id] : heard;
  }

  /** The channel on which a segment is heard. */
  channelOfSegment({ label }: Segment): number | undefined {
    return this.channelOf(this.voicesOf(label)[0]);
  }

  /** The channel on which somebody is heard, judged by all of their segments. */
  channelOf(classId: string | undefined): number | undefined {
    const { channels } = this.state;
    if (!channels.length || !classId) return undefined;
    const { segments, heardOn } = this;
    if (heardOn.channels !== channels || !sameTimes(heardOn.segments, segments)) {
      const times = new Map<string, number[]>();
      channels.forEach(({ sounds }, channel) => {
        let first = 0;
        for (const { start, end, label } of segments) {
          const voices = this.voicesOf(label);
          if (!voices.length) continue;
          while (first < sounds.length && sounds[first]!.end <= start) first++;
          // Everybody's microphone hears a little of the others, so the sound must fit as well.
          let fits = 0;
          for (let i = first; i < sounds.length && sounds[i]!.start < end; i++) {
            const sound = sounds[i]!;
            const shared = Math.min(end, sound.end) - Math.max(start, sound.start);
            fits += shared ** 2 / (Math.max(end, sound.end) - Math.min(start, sound.start));
          }
          for (const who of voices) {
            const all = times.get(who) ?? channels.map(() => 0);
            all[channel]! += fits;
            times.set(who, all);
          }
        }
      });
      const by = new Map<string, number>();
      for (const [id, all] of times) {
        const most = Math.max(...all);
        if (most > 0) by.set(id, all.indexOf(most));
      }
      this.heardOn = { segments, channels, by };
    }
    heardOn.segments = segments;
    return this.heardOn.by.get(classId);
  }

  /** Who is known to speak on a channel. */
  speakerOn(channel: number): string | undefined {
    const said = this.speakers.get(channel);
    if (said) return said;
    const counts = new Map<string, number>();
    for (const { label } of this.segments)
      if (label.class_id && this.channelOf(label.class_id) === channel)
        counts.set(label.class_id, (counts.get(label.class_id) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /** The class for a new segment on a channel: who speaks there, or the next one with a number. */
  classFor(channel: number | null | undefined): string | undefined {
    const active = this.activeClass;
    if (channel == null || !active || !this.isVoice(active)) return active;
    const known = this.speakerOn(channel);
    if (known) return known;
    const taken = new Set([
      ...this.speakers.values(),
      ...this.segments.map((s) => s.label.class_id),
    ]);
    if (!taken.has(active)) return active;
    return this.classes.find((c) => this.numbered.has(c.id) && !taken.has(c.id))?.id ?? active;
  }

  /** Lets one channel be heard alone, and marks its speaker from now on. */
  listenTo(channel: number | null): void {
    const { channels } = this.state;
    if (!channels.length) return;
    this.player.listenTo(channel, channels.length);
    this.set({ channel });
    const activeClass = this.classFor(channel);
    if (channel !== null && activeClass) this.session.store.setState({ activeClass });
  }

  nextChannel(): void {
    const { channel, channels } = this.state;
    this.listenTo(channel === channels.length - 1 ? null : (channel ?? -1) + 1);
  }

  /** While one channel is heard alone, choosing a class says who speaks on it. */
  private classChanged(classId: string | null): void {
    const { channel } = this.state;
    if (channel === null || !classId || !this.isVoice(classId)) return;
    if (this.selected.every((s) => this.session.isDone(s.id))) this.speakers.set(channel, classId);
  }

  /** The waveform that tells where somebody begins and ends to speak. */
  private peaksFor(classId: string | undefined, channel = this.channelOf(classId)): Peaks | null {
    const { channels } = this.state;
    return channels[channel ?? this.state.channel ?? -1] ?? this.peaks;
  }

  // --- Frames and the view -------------------------------------------------------------------

  /** Told in every frame in which something moved, with the position of the playhead. */
  onFrame(listener: (now: number) => void): () => void {
    this.listeners.add(listener);
    this.wake();
    return () => this.listeners.delete(listener);
  }

  readonly wake = (): void => {
    this.frame ||= requestAnimationFrame(this.tick);
  };

  private readonly tick = (): void => {
    this.frame = 0;
    const { player, view } = this;
    player.stopAtEnd();
    const { now, playing } = player;
    let sounding: string | null = null;
    for (const s of this.segments) {
      if (s.start > now) break;
      if (now < s.end) sounding = s.id;
    }
    if (sounding !== this.state.sounding || playing !== this.state.playing)
      this.set({ sounding, playing });
    if (this.width) {
      const span = this.width / view.scale;
      // Turn the page, unless somebody looks at another place on purpose.
      if (playing && this.inSight && (now > view.from + span * 0.97 || now < view.from))
        this.show(now - span * 0.05, view.scale);
      this.inSight = now >= this.view.from && now <= this.view.from + span;
    }
    if (playing && performance.now() - this.touched > 5000) {
      this.touched = performance.now();
      this.session.activity.touch();
    }
    for (const listener of this.listeners) listener(now);
    if (playing) this.wake();
  };

  /** Shows the recording from a time on, as far as there is any. */
  show(from: number, scale: number): void {
    if (!this.width || !this.duration) return;
    const { parts, width } = this;
    // The last part may end after the recording.
    const all = Math.max(this.duration, parts ? parts.count * parts.length : 0);
    const next = Math.max(width / all, Math.min(this.closest, scale));
    const latest = all - width / next;
    this.wanted = { from: Math.max(0, Math.min(latest, from)), scale: next };
    this.view = parts ? parts.whole(this.wanted.from, next, width) : this.wanted;
    this.wake();
  }
  private get closest(): number {
    return this.state.samples instanceof Stream ? CLOSEST_HIGH : CLOSEST;
  }
  get shown(): Range {
    return { start: this.view.from, end: this.view.from + this.width / this.view.scale };
  }

  /** Moves along by pixels. */
  scroll(by: number): void {
    const { from, scale } = this.wanted;
    this.show(from + by / scale, scale);
  }

  /** The drawing got another size. The first time, long recordings begin with half a minute. */
  resize(width: number): void {
    const { width: before, view, parts } = this;
    this.width = width;
    // As many parts as before, also when what stands beside them is closed.
    if (before) return this.show(view.from, parts ? (view.scale * width) / before : view.scale);
    this.show(0, width / (parts?.opening ?? (this.duration <= 60_000 ? this.duration : OPENING)));
    const at = resumeAt(this.session);
    if (parts) parts.mark(parts.at(at));
    else this.seek(at);
  }

  /** Zooms around a time that stays where it is: under the pointer, or the playhead. */
  zoom(by: number, around?: number): void {
    const { from, scale } = this.wanted;
    const span = this.width / scale;
    const { now } = this.player;
    const fixed = around ?? (now >= from && now <= from + span ? now : from + span / 2);
    const next = Math.max(this.width / this.duration, Math.min(this.closest, scale * by));
    this.show(fixed - ((fixed - from) * scale) / next, next);
  }

  showAll(): void {
    this.show(0, 0);
  }

  showSelection(): void {
    const { start, end } = this.around(this.selected) ?? { start: 0, end: this.duration };
    const span = (end - start) * 1.3;
    this.show(start - (end - start) * 0.15, this.width / span);
  }

  /** Moves a part of the recording into sight when it is not. */
  reveal({ start, end }: Range): void {
    const { from, scale } = this.view;
    const span = this.width / scale;
    if (start >= from && (end <= from + span || start <= from + span * 0.5)) return;
    this.show(start - span * 0.1, scale);
  }

  // --- Playing -------------------------------------------------------------------------------

  /** Plays or pauses. While repeating is on, it stays in the selected segment. */
  toggle(): void {
    if (this.player.playing) return this.player.pause();
    const part = this.parts?.marked ?? (this.state.loop ? this.selected[0] : undefined);
    this.player.play(part ?? null, part && this.isIn(part) ? undefined : part?.start);
  }

  seek(ms: number): void {
    const to = Math.max(0, Math.min(this.duration, ms));
    this.player.seek(to);
    this.reveal({ start: to, end: to });
    this.wake();
  }

  skip(ms: number): void {
    this.seek(this.player.now + ms);
  }

  /** The same for the arrow keys, which begin where people look. */
  step(ms: number): void {
    const { from, scale } = this.view;
    this.seek(Math.max(from, Math.min(from + this.width / scale, this.player.now)) + ms);
  }

  playSelected(): void {
    const part = this.around(this.selected);
    if (part) this.player.play(part);
  }

  toggleLoop(): void {
    const loop = !this.state.loop;
    this.player.loop = loop;
    this.set({ loop });
    if (!this.player.playing) return;
    const part = loop ? this.selected[0] : undefined;
    this.player.play(part ?? null, part && !this.isIn(part) ? part.start : undefined);
  }

  /** Speeds for what is too high or too low to be heard stay with the project. */
  setRate(rate: number, keep = true): void {
    this.player.rate = rate;
    this.set({ rate });
    if (!keep) return;
    if (!shiftsPitch(rate)) localStorage.setItem(RATE, String(rate));
    if (shiftsPitch(rate) || this.chosen.rate) this.choose({ rate });
  }

  get rates(): readonly number[] {
    return this.hasBoxes ? ALL_RATES : RATES;
  }

  faster(steps: number): void {
    const { rates } = this;
    const at = rates.findIndex((r) => r >= this.state.rate) + steps;
    this.setRate(rates[Math.max(0, Math.min(rates.length - 1, at))]!);
  }

  private isIn({ start, end }: Range): boolean {
    const { now } = this.player;
    return now >= start && now < end;
  }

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

  private around(segments: readonly Range[]): Range | null {
    if (!segments.length) return null;
    return { start: segments[0]!.start, end: Math.max(...segments.map((s) => s.end)) };
  }

  private selectionChanged(): void {
    this.hearBand();
    const [segment, more] = this.selected;
    if (!segment || more) return this.wake();
    if (this.parts) {
      this.parts.markOver(segment);
      this.session.setDrawing(true); // a class is for the parts of it that are marked
    } else this.reveal(segment);
    if (this.state.loop && this.player.playing && !this.isIn(segment)) this.player.play(segment);
    this.wake();
  }

  isInParts(): boolean {
    return true;
  }
  /** Other parts are marked. Whoever has listened to the ones before hears them at once. */
  marked(range: Range): void {
    const { lastMarked: before } = this;
    this.lastMarked = range;
    this.reveal({ start: range.start + 1, end: range.end - 1 });
    const isListening = this.player.playing || this.player.now >= before.end - 1;
    if (range.start === before.start && this.player.now) return this.wake();
    if (isListening) this.player.play(range);
    else this.player.seek(Math.min(this.duration, range.start));
    this.wake();
  }

  /** The text field that has the focus, and its segment. */
  private get typing(): { id: string; field: HTMLTextAreaElement } | null {
    const field = document.activeElement;
    const id = field instanceof HTMLTextAreaElement ? field.dataset.segment : undefined;
    return id ? { id, field: field as HTMLTextAreaElement } : null;
  }

  /** Selects a segment. Whoever is typing goes on in its text. */
  open(segment: Segment, { type = !!this.typing, caret = segment.text.length } = {}): void {
    const isWritten = type && this.hasText(segment);
    // A segment that was just made is done, unless its text is still to come.
    if (isWritten || !this.session.isDone(segment.id)) this.session.select([segment.id]);
    if (isWritten) this.set({ focus: { id: segment.id, caret } });
    else if (type) this.typing?.field.blur();
    if (!this.player.playing && !this.isIn(segment)) this.seek(segment.start);
  }

  /** The segment after or before the selected one, or else the playhead. */
  private neighbor(step: 1 | -1): Segment | undefined {
    const { segments } = this;
    const selected = this.selected.at(step > 0 ? -1 : 0);
    if (selected) return segments[segments.indexOf(selected) + step];
    const { now } = this.player;
    return step > 0 ? segments.find((s) => s.end > now) : segments.findLast((s) => s.start < now);
  }

  go(step: 1 | -1): void {
    const next = this.neighbor(step);
    if (next) this.open(next);
  }

  /** To the segment before or after. While it plays, that one is heard from its beginning. */
  jump(step: 1 | -1): void {
    const next = this.neighbor(step);
    if (!next) return;
    this.open(next);
    if (this.player.playing) this.player.play(next);
    else this.seek(next.start);
  }

  /** Done with this segment: a suggestion counts as checked, and the next one plays. */
  finish(): void {
    const { readOnly } = this.session.state;
    const { selected } = this;
    if (!readOnly) this.confirm(selected);
    const next = this.neighbor(1);
    if (!next) return this.player.pause();
    this.open(next);
    this.player.play(next);
  }

  /** These are right, and so are the words that a model was unsure of. */
  confirm(segments: readonly Segment[]): void {
    this.session.change((draft) => {
      for (const { label } of segments) {
        const words = label.data.words?.map(({ confidence: _, ...word }) => word);
        if (!isSuggestion(label) && !label.data.words?.some((w) => w.confidence != null)) continue;
        draft.put({ ...label, edited: true, data: { ...label.data, ...(words && { words }) } });
      }
    });
  }

  /** Chooses the next word that a model was unsure of, and plays from just before it. */
  nextUnsure(): void {
    const { now } = this.player;
    const { focus } = this.state;
    const all = this.segments.flatMap((segment) =>
      placedIn(segment)
        .filter(({ word }) => isUnsure(word))
        .map((placed) => ({ segment, placed })),
    );
    const from = all.findIndex(
      ({ segment, placed }) => segment.id === focus?.id && placed.start === focus.caret,
    );
    const next =
      (from >= 0 ? all[from + 1] : undefined) ??
      all.find(({ placed }) => placed.word.start_ms > now) ??
      all[0];
    if (!next) return void toast("No word is left that a model was unsure of");
    const { segment, placed } = next;
    this.session.select([segment.id]);
    if (!this.session.state.readOnly)
      this.set({ focus: { id: segment.id, caret: placed.start, until: placed.end } });
    const { start_ms, end_ms } = placed.word;
    this.player.play({ start: Math.max(0, start_ms - BEFORE), end: end_ms + BEFORE });
  }

  /** Enter outside of a text: begins to type, or goes on where there is nothing to type. */
  enter(): void {
    const [segment] = this.selected;
    if (!segment || !this.hasText(segment) || this.session.state.readOnly) return this.finish();
    this.open(segment, { type: true });
    this.player.play(segment);
  }

  /**
   * Sounds without a label. Without a waveform, any part without a label. With a channel for each
   * person, only their own segments count, so somebody who speaks over others is found as well.
   */
  get unlabeled(): Piece[] {
    if (this.onlyBoxes) return []; // a forest is never silent
    const { segments, peaks, left } = this;
    if (this.parts) return this.duration ? this.parts.unlabeled : [];
    const { channels, written } = this.state;
    const known = [peaks, channels, written];
    if (!left || known.some((k, i) => k !== left.for[i]) || !sameTimes(left.segments, segments)) {
      const sounds = peaks?.sounds ?? [{ start: 0, end: this.duration }];
      const pieces: Piece[] = channels.length
        ? channels.flatMap((own, channel) => {
            const here = segments.filter((s) => (this.channelOfSegment(s) ?? channel) === channel);
            return uncovered(own.sounds, here, PIECE).map((p) => ({ ...p, channel }));
          })
        : uncovered(sounds, segments, PIECE);
      this.left = { segments, for: known, pieces: pieces.sort((a, b) => a.start - b.start) };
    }
    return this.left!.pieces;
  }

  /** What is left on the channel that is heard, or when nothing is, on all. */
  private get nextPieces(): Piece[] {
    const { channel } = this.state;
    const here = this.unlabeled.filter((p) => channel === null || p.channel === channel);
    return here.length ? here : this.unlabeled;
  }

  /** Two people at once are one sound here, so nothing can say that all of them have a label. */
  get mayOverlap(): boolean {
    if (this.parts || this.onlyBoxes) return false;
    const voices = this.classes.filter((c) => this.isVoice(c.id));
    return !this.state.channels.length && !!this.segments.length && voices.length > 1;
  }

  /** Plays it all from the beginning, to find what only ears can. */
  listenAgain(): void {
    this.typing?.field.blur();
    this.session.select([]);
    this.seek(0);
    this.player.play();
  }

  goToUnlabeled(): void {
    if (this.parts) {
      this.session.select([]);
      return this.parts.next();
    }
    const pieces = this.nextPieces;
    const next = pieces.find((p) => p.start > this.player.now + 1) ?? pieces[0];
    if (!next) return;
    if (this.state.channel !== null && next.channel !== this.state.channel)
      this.listenTo(next.channel ?? null);
    this.typing?.field.blur();
    this.session.select([]);
    this.seek(next.start);
    this.reveal(next);
  }

  // --- Marking -------------------------------------------------------------------------------

  get activeClass(): string | undefined {
    const { activeClass } = this.session.state;
    return (this.classes.find((c) => c.id === activeClass) ?? this.classes[0])?.id;
  }

  add(area: Area, classId = this.activeClass): Segment | null {
    if (!classId || this.session.state.readOnly) return null;
    const band = area.band ?? (this.isBox(classId) ? this.likelyBand(classId) : undefined);
    const data = this.dataOf({ ...area, band });
    if (data.end_ms - data.start_ms < SHORTEST) return null;
    const id = this.session.add({ class_id: classId, kind: "segment", data });
    this.session.select([id]);
    return this.segments.find((s) => s.id === id)!;
  }

  /** An area as a label has it. Boxes are exact to a thousandth, others to a millisecond. */
  private dataOf({ start, end, band }: Area) {
    const exact = (ms: number) => (band ? Math.round(ms * 1000) / 1000 : Math.round(ms));
    const data = {
      start_ms: Math.max(0, exact(start)),
      end_ms: exact(Math.min(this.duration || end, end)),
    };
    if (!band) return data;
    const round = (hz: number) => Math.max(0, Math.round(hz * 10) / 10);
    return { ...data, low_hz: round(band.low), high_hz: round(band.high) };
  }

  setTimes(segment: Segment, area: Area, merge?: string): void {
    const data = { ...segment.label.data, ...this.dataOf({ band: segment.band, ...area }) };
    const { start_ms, end_ms, low_hz, high_hz, words } = data;
    if (end_ms - start_ms < SHORTEST || (low_hz ?? 0) >= (high_hz ?? 1)) return;
    if (start_ms === segment.start && end_ms === segment.end)
      if (low_hz === segment.band?.low && high_hz === segment.band?.high) return;
    if (words) data.words = within(words, { start: start_ms, end: end_ms });
    this.session.update(segment.id, { data }, merge);
    this.hearBand();
  }

  setWords(segment: Segment, words: Word[]): void {
    this.session.update(segment.id, { data: { ...segment.label.data, words } });
  }

  /** The playhead, or where sound begins or ends just next to it. */
  private heard(begins?: boolean, classId?: string): number {
    const { now } = this.player;
    const peaks = this.peaksFor(classId);
    return (this.state.snap ? peaks?.border(now, REACH, begins) : null) ?? now;
  }

  /** Begins a segment at the playhead. One that is open ends there: the next person speaks. */
  begin(): void {
    if (this.session.state.readOnly || !this.activeClass) return;
    const open = this.state.draft !== null;
    const at = this.heard(open ? undefined : true);
    if (open) this.end(at);
    else this.session.select([]);
    this.setDraft(at);
  }

  /** Ends the open segment at the playhead, or the selected one when none is open. */
  end(at = this.heard(false)): void {
    const { draft } = this.state;
    if (draft === null) return this.moveEdge("end");
    this.setDraft(null);
    this.add({ start: Math.min(draft, at), end: Math.max(draft, at) });
  }

  setDraft(draft: number | null): void {
    this.set({ draft });
    this.wake();
  }

  /** Moves an edge of the selected segment to the playhead. */
  moveEdge(edge: "start" | "end"): void {
    const [segment, more] = this.selected;
    if (segment && !more)
      this.setTimes(segment, {
        ...rangeOf(segment),
        [edge]: this.heard(edge === "start", segment.label.class_id),
      });
  }

  /** By milliseconds, or boxes by as many pixels as these are tens. */
  nudge(edge: "start" | "end", ms: number): void {
    const [segment, more] = this.selected;
    if (!segment || more) return;
    const by = segment.band ? ms / 10 / this.view.scale : ms;
    const range = { ...rangeOf(segment), [edge]: segment[edge] + by };
    this.setTimes(segment, range, `nudge:${segment.id}:${edge}`);
  }

  /** Labels a part that has no label yet, from the sound that begins it. */
  labelFrom({ start, channel }: Piece): void {
    this.player.pause();
    this.seek(start);
    this.labelHere(start, channel);
  }

  /** Labels the sound at the playhead, or the next one without a label. */
  labelHere(now = this.player.now, channel?: number): void {
    const pieces =
      channel === undefined ? this.nextPieces : this.unlabeled.filter((p) => p.channel === channel);
    const piece = pieces.find((p) => p.end > now);
    const segment = piece && this.add(piece, this.classFor(piece.channel));
    if (!segment) return;
    this.open(segment, { type: this.hasText(segment) });
    this.player.play(segment);
  }

  /**
   * Divides the segment at the playhead. The text is divided at the cursor when it is in it. Where
   * words have times, both are divided between the two words that are closest.
   */
  split(): void {
    const { typing } = this;
    const segment = this.selected.find((s) => this.isIn(s)) ?? this.byId(this.state.sounding);
    if (!segment) return;
    const at = this.player.now;
    const share = (at - segment.start) / (segment.end - segment.start);
    const inside = typing?.id === segment.id;
    const words = placedIn(segment);
    const gap = inside ? null : gapAt(segment.label.data.words ?? [], at);
    if (gap) return this.divide(segment, gap.at, splitText(segment.text, words[gap.count]!.start));
    this.divide(
      segment,
      at,
      splitText(segment.text, inside ? typing.field.selectionEnd : { share }),
    );
  }

  /** Divides the segment at the text cursor, at a pause close to when that was probably said. */
  splitAtCursor(): void {
    const { typing } = this;
    const segment = this.byId(typing?.id);
    if (!typing || !segment) return;
    const caret = typing.field.selectionEnd;
    const length = segment.end - segment.start;
    const words = placedIn(segment);
    const count = words.filter((w) => w.start + w.end <= 2 * caret).length;
    const [before, after] = [words[count - 1], words[count]];
    if (before && after) {
      const at = (before.word.end_ms + after.word.start_ms) / 2;
      return this.divide(segment, at, splitText(segment.text, after.start));
    }
    const guess = segment.start + (length * caret) / Math.max(1, segment.text.length);
    const within = Math.min(600, length * 0.2);
    const at = this.peaksFor(segment.label.class_id)?.quietest(guess, within) ?? guess;
    this.divide(segment, at, splitText(segment.text, caret));
  }

  private byId(id: string | null | undefined): Segment | undefined {
    return this.segments.find((s) => s.id === id);
  }

  private divide(segment: Segment, time: number, [before, after]: [string, string]): void {
    const at = Math.round(time);
    if (at - segment.start < SHORTEST || segment.end - at < SHORTEST) return;
    const { label } = segment;
    const id = newId();
    const text = (said: string) => segment.text && { text: said || null };
    const { words } = label.data;
    const first = (words ?? []).filter((w) => w.start_ms + w.end_ms <= 2 * at);
    const second = words?.slice(first.length);
    const timed = (own: Word[] | null | undefined, range: Range) =>
      own && { words: within(own, range) };
    this.session.change((draft) => {
      const earlier = timed(words && first, { start: segment.start, end: at });
      draft.put({ ...label, data: { ...label.data, end_ms: at, ...text(before), ...earlier } });
      const later = timed(second, { start: at, end: segment.end });
      const data = { ...label.data, start_ms: at, ...text(after), ...later };
      draft.put({ ...label, id, data, edited: label.source !== "human" });
    });
    const made = this.byId(id);
    if (made) this.open(made, { caret: 0 });
  }

  /** Joins the selected segments and their texts, or the selected one with the next like it. */
  join(): void {
    const { selected, segments } = this;
    const [first, ...rest] = selected;
    if (!first) return;
    if (!rest.length) {
      // In between, somebody else may say something.
      const isLike = (s: Segment) => s.label.class_id === first.label.class_id;
      const next = segments.slice(segments.indexOf(first) + 1).find(isLike);
      if (!next) return void toast("Nothing of the same class comes after it");
      rest.push(next);
    }
    const all = [first, ...rest];
    const { start, end } = this.around(all)!;
    const text = joinTexts(all.map((s) => s.text));
    const spoken = all.filter((s) => s.text.trim());
    const isTimed = spoken.every((s) => s.label.data.words?.length);
    const words = isTimed ? spoken.flatMap((s) => s.label.data.words!) : null;
    const bands = all.flatMap((s) => s.band ?? []);
    const band = bands.length && {
      low_hz: Math.min(...bands.map((b) => b.low)),
      high_hz: Math.max(...bands.map((b) => b.high)),
    };
    const data = {
      ...first.label.data,
      start_ms: start,
      end_ms: end,
      ...(text && { text }),
      ...(band || {}),
      ...(words?.length ? { words } : { words: undefined }),
    };
    const attributes = Object.assign(
      {},
      ...rest.map((s) => s.label.attributes),
      first.label.attributes,
    );
    this.session.change((draft) => {
      for (const { id } of rest) draft.remove(id);
      draft.put({ ...first.label, data, attributes } as SegmentLabel);
    });
    const joined = this.byId(first.id);
    if (joined) this.open(joined, { caret: first.text.trim().length });
  }

  remove(): void {
    const { selected } = this;
    if (!selected.length && this.parts) return this.parts.clear();
    if (!selected.length || this.session.state.readOnly) return;
    const next = this.neighbor(1);
    this.session.remove(selected.map((s) => s.id));
    if (next) this.session.select([next.id]);
  }

  // --- Correcting ----------------------------------------------------------------------------

  /** Stops, and selects the word that was just said, so that typing replaces it. */
  correct(): void {
    const { now } = this.player;
    const heard = now - REACTION * this.state.rate;
    // Of several people at once, whoever says most is more likely meant than a "yeah".
    const [longest] = this.segments
      .filter((s) => s.start <= now && s.end > heard)
      .sort((a, b) => b.text.length - a.text.length);
    const segment =
      this.selected.find((s) => this.isIn(s)) ??
      longest ??
      this.segments.findLast((s) => s.start <= now);
    if (!segment?.text || this.session.state.readOnly) return;
    this.player.pause();
    const word =
      placedIn(segment).findLast((w, i) => w.word.start_ms <= heard || !i) ??
      wordAt(segment, Math.min(heard, segment.end));
    if (!word) return;
    this.session.select([segment.id]);
    this.set({ focus: { id: segment.id, caret: word.start, until: word.end } });
  }

  /** Goes on listening from the place in the text that was corrected, through all that follows. */
  resume(segment: Segment, caret: number): void {
    this.typing?.field.blur();
    const share = caret / Math.max(1, segment.text.length);
    const word = placedIn(segment).find((w) => w.end >= caret)?.word;
    const at = word?.end_ms ?? segment.start + share * (segment.end - segment.start);
    this.player.play(null, Math.max(segment.start, at - BEFORE));
  }

  /** The word next to what is selected in the text, also beyond the segment it is in. */
  otherWord(segment: Segment, from: Range, step: 1 | -1): void {
    const { segments } = this;
    let [owner, word]: [Segment | undefined, Range | undefined] = [
      segment,
      nextWord(segment.text, from, step),
    ];
    while (owner && !word) {
      owner = segments[segments.findIndex((s) => s.id === owner!.id) + step];
      const outside = step > 0 ? 0 : (owner?.text.length ?? 0);
      word = owner && nextWord(owner.text, { start: outside, end: outside }, step);
    }
    if (!owner || !word) return;
    this.session.select([owner.id]);
    this.set({ focus: { id: owner.id, caret: word.start, until: word.end } });
  }

  setText(segment: Segment, text: string): void {
    const { label } = segment;
    const { words } = label.data;
    const before =
      this.typed?.now === label ? this.typed.before : words && { text: segment.text, words };
    const timed = before && { words: wordsFor(text, before, segment) };
    const data = { ...label.data, text: text || null, ...timed };
    this.session.update(segment.id, { data }, `text:${segment.id}`);
    const now = this.byId(segment.id)?.label;
    this.typed = before && now ? { now, before } : null;
  }

  /** Goes to the word at a place in the text. */
  goToWord(words: readonly Placed[], caret: number): void {
    const word = words.find((w) => w.start <= caret && caret <= w.end);
    if (word) this.seek(word.word.start_ms);
  }

  // --- Who speaks ----------------------------------------------------------------------------

  /** Whether there are people to tell apart. */
  get hasVoices(): boolean {
    return this.numbered.size > 1 || this.segments.some((s) => s.label.data.voice != null);
  }

  /** The segments of the same voice: those of a class, or what a model heard as one person. */
  ofSameVoice(segment: Segment): Segment[] {
    const { class_id, data } = segment.label;
    const { voice } = data;
    if (!class_id && voice == null) return [segment];
    return this.segments.filter(
      ({ label }) => label.class_id === class_id && (voice == null || label.data.voice === voice),
    );
  }

  /** Says who speaks, for all segments of the same voice at once. */
  nameVoice(segment: Segment, classId: string): void {
    const all = this.ofSameVoice(segment);
    this.session.reclass(
      all.map((s) => s.id),
      classId,
    );
    this.session.store.setState({ activeClass: classId });
    if (segment.text) this.setWritten(classId, true);
    toast(
      all.length > 1
        ? `${all.length} segments are of ${this.session.nameOf(classId)} now`
        : `This segment is of ${this.session.nameOf(classId)} now`,
      { label: "Undo", run: () => this.session.undo() },
    );
  }

  /** What to call who speaks: the class, or the number that a model gave to the voice. */
  nameOf({ label }: Segment): string {
    if (label.class_id) return this.session.nameOf(label.class_id);
    return label.data.voice == null ? NOBODY.name : `Voice ${label.data.voice}`;
  }

  /** What the person or model that somebody compares with has marked. */
  compared(): { name: string; segments: Segment[] } | null {
    const { comparing, workspace } = this.session.state;
    const set = workspace.others.find((o) => o.assignment_id === comparing);
    if (!set) return null;
    const name = set.user?.name ?? set.origin ?? `Person ${workspace.others.indexOf(set) + 1}`;
    return { name, segments: this.withMyNumbers(segmentsIn(set.annotations as SegmentLabel[])) };
  }

  /** Calls their Speaker 1 what I call the same voice, so that both are in the same color. */
  private withMyNumbers(theirs: Segment[]): Segment[] {
    const names = sameVoices(this.segments, theirs, this.numbered);
    return theirs.map((s) => {
      const class_id = names.get(s.label.class_id) ?? s.label.class_id;
      return class_id === s.label.class_id ? s : { ...s, label: { ...s.label, class_id } };
    });
  }
}

/** What somebody chose for the spectrograms of a project. */
interface Chosen {
  spectrum?: boolean;
  look?: Look;
  tall?: number;
  rate?: number;
}

const rangeOf = ({ start, end }: Range): Range => ({ start, end });
