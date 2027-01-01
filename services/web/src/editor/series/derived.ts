/**
 * A recording as its project looks at it: each lane is one channel, or one minus others, filtered
 * or computed. For everything that draws and searches it is a copy like the one of the server, with
 * the same levels. Its pieces are made when somebody looks at them, and the coarse levels also in
 * the background, so that all of a night shows the filtered signal too.
 */
import type { Segment } from "../audio/segments";
import { type Block, type Channel, type Clock, Copy, type Level, REDUCED } from "./copy";
import { type Done, marginOf, PAIRS, rowsOf, type Shows, type Task, windowOf } from "./filters";
import { filtersOf, type Planned } from "./lanes";
import type { Workshop } from "./workshop";

const TILE = REDUCED ** PAIRS * 2; // samples in a piece, a whole number of buckets of its levels
const RUN = 8; // pieces made at once at most
const TILED = 2; // levels from 0 that are kept in pieces. Coarser ones fit in memory as a whole
const OVERVIEW = 2048; // buckets in the coarsest level at most
const KEPT = 600; // pieces of each lane that stay in memory
const SURE = 24; // pieces after which the height of a lane no longer changes
const MOST = 1024 ** 3; // bytes of a recording that are read in the background
const ORDER = [0, 4, 2, 6, 1, 5, 3, 7]; // pieces from all over the recording come first
const BAND: [number, number] = [0.5, 30]; // Hz, when a lane does not say it
const PAUSE = 3000; // ms without a beat from where the line of the heart rate is interrupted

/** What a lane is made with. Lanes with the same recipe share what was made already. */
interface Recipe {
  parts: Planned["parts"];
  shows: Shows;
  band: [number, number];
  high: number | null;
  low: number | null;
  notch: number | null;
}

/** The pieces of one lane. */
class Made {
  readonly levels: Level[];
  readonly step: number;
  readonly rate: number;
  /** Samples of the recording for each of its own, more than one for what is computed from many. */
  readonly each: number;
  readonly rows: number = 1;
  /** Between which values it lies, as far as it was made. */
  typical: [number, number] = [Number.NaN, Number.NaN];
  ends: [number, number] = [Number.NaN, Number.NaN];
  private readonly count: number;
  private readonly clock: Clock;
  private readonly whole = new Map<number, Block>();
  private readonly tiles = new Map<string, Block>();
  private readonly done: Uint8Array;
  private readonly pending = new Map<number, { promise: Promise<void>; keeps: boolean }>();
  private readonly seen: Pick<Done, "typical" | "ends">[] = [];

  constructor(
    private readonly source: Copy,
    readonly recipe: Recipe,
    private readonly workshop: Workshop,
  ) {
    const { shows, band, parts } = recipe;
    this.clock = source.clocks[source.channels[parts[0]!.channel]!.clock]!;
    const { step, gap, count } = this.clock;
    // Samples that were not taken regularly are brought to a regular step, without what is missing.
    this.step = step ?? Math.min(gap! / 6, source.length / count);
    this.count = step ? count : Math.ceil(source.length / this.step);
    this.rate = 1000 / this.step;
    this.done = new Uint8Array(Math.ceil(this.count / TILE));
    const isSpectrum = shows === "power" || shows === "spectrogram";
    this.each = isSpectrum ? windowOf(this.rate).hop : 1;
    if (shows === "spectrogram") this.rows = rowsOf(band, this.rate);
    this.levels = [];
    for (let n = Math.ceil(this.count / this.each), level = 0; ; n = Math.ceil(n / REDUCED)) {
      const isTiled = !isSpectrum && level < TILED;
      this.levels.push({ at: 0, count: n, block: isTiled ? TILE / REDUCED ** level : n });
      if (!isTiled) this.whole.set(level, blank(n * (level ? 2 : this.rows), n));
      level++;
      if (isSpectrum || n <= OVERVIEW) break;
    }
  }

  there(level: number, from: number, to: number): Block[] | null {
    const whole = this.whole.get(level);
    if (whole) return [whole];
    const { block, count } = this.levels[level]!;
    const found: Block[] = [];
    for (let n = Math.floor(Math.max(0, from) / block); n * block < Math.min(to, count); n++) {
      const key = `${level}/${n}`;
      const one = this.tiles.get(key);
      if (!one) return null;
      this.tiles.delete(key); // those that were not looked at for the longest time come first
      this.tiles.set(key, one);
      found.push(one);
    }
    return found;
  }

  /** The pieces that some entries of a level lie in, from the first to before the last. */
  private piecesOf(level: number, from: number, to: number): [number, number] {
    const size = (this.each * REDUCED ** level) / TILE;
    const end = Math.min(to, this.levels[level]!.count);
    return [
      Math.floor(Math.max(0, from) * size),
      Math.min(this.done.length, Math.ceil(end * size)),
    ];
  }

  isWhole(level: number, from: number, to: number): boolean {
    if (!this.whole.has(level)) return true; // or there() had said that it is not there
    const [a, b] = this.piecesOf(level, from, to);
    return !this.done.subarray(a, b).includes(0);
  }

  async load(level: number, from: number, to: number, isUrgent: boolean): Promise<void> {
    const [a, b] = this.piecesOf(level, from, to);
    const isWhole = this.whole.has(level);
    const waiting: Promise<void>[] = [];
    for (let n = a; n < b; ) {
      const first = n++;
      if (isWhole ? this.done[first] : this.tiles.has(`${level}/${first}`)) continue;
      const known = this.pending.get(first);
      if (known) {
        known.keeps ||= !isWhole;
        waiting.push(known.promise);
        continue;
      }
      while (n < Math.min(b, first + RUN) && !this.pending.has(n) && !(isWhole && this.done[n]))
        n++;
      const end = n;
      const job = { promise: Promise.resolve(), keeps: !isWhole };
      for (let i = first; i < end; i++) this.pending.set(i, job);
      job.promise = this.workshop
        .run(() => this.taskFor(first, end), isUrgent)
        .then((done) => this.keep(first, end, done, job.keeps))
        .finally(() => {
          for (let i = first; i < end; i++) this.pending.delete(i);
        });
      waiting.push(job.promise);
    }
    await Promise.all(waiting);
  }

  /** Gets what some pieces are made of: their samples, and as many around them as filters need. */
  private async taskFor(a: number, b: number): Promise<Omit<Task, "id">> {
    const { recipe, rate, source, clock } = this;
    const { shows, band, parts, ...filters } = recipe;
    const margin = marginOf(filters, shows, rate);
    const [first, last] = [a * TILE, Math.min(this.count, b * TILE)];
    const [from, to] = [Math.max(0, first - margin), Math.min(this.count, last + margin)];
    const range = await this.rangeOf(from, to);
    if (!source.there(clock, 0, ...range)) await source.load(clock, 0, ...range);
    return {
      sources: parts.map(({ channel, weight }) => ({
        values: this.read(clock.members.indexOf(channel), from, to, range),
        weight,
      })),
      ...{ rate, filters, shows, band },
      from: first - from,
      count: last - first,
    };
  }

  /** Which samples of the recording are needed. Where they lie is first known from coarser ones. */
  private async rangeOf(from: number, to: number): Promise<[number, number]> {
    const { source, clock, step } = this;
    if (clock.step !== null) return [from, to];
    let range: [number, number] = [0, clock.count];
    for (let level = clock.coarsest; level >= 0; level--) {
      const [a, b] = source.range(clock, level, from * step, to * step);
      range = [Math.max(0, a - 1), Math.min(clock.levels[level]!.count, b + 1)];
      await source.load(clock, level, ...range);
    }
    return range;
  }

  private read(member: number, from: number, to: number, [a, b]: [number, number]): Float32Array {
    const { source, clock, step } = this;
    const found = new Float32Array(to - from).fill(Number.NaN);
    const blocks = source.there(clock, 0, a, b)!;
    if (clock.step !== null) {
      for (const { first, values } of blocks) {
        const own = values[member]!;
        const start = Math.max(0, from - first);
        if (start < own.length && first < to)
          found.set(own.subarray(start, Math.min(own.length, to - first)), first + start - from);
      }
      return found;
    }
    let [before, last] = [Number.NEGATIVE_INFINITY, Number.NaN];
    for (const { first, count, times, values } of blocks)
      for (let i = Math.max(0, a - first); i < Math.min(count, b - first); i++) {
        const [at, value] = [times![i]! / step - from, values[member]![i]!];
        const isNext = (at - before) * step <= clock.gap!;
        for (let k = Math.max(0, Math.ceil(isNext ? before : at - 0.5)); k <= at; k++)
          if (k < found.length)
            found[k] = isNext ? last + ((value - last) * (k - before)) / (at - before) : value;
        [before, last] = [at, value];
      }
    return found;
  }

  private keep(a: number, b: number, done: Done, keeps: boolean): void {
    const { values, pairs } = done;
    const fine = [values, ...pairs];
    for (const [level, { count, block }] of this.levels.entries()) {
      const whole = this.whole.get(level);
      if (!whole) {
        for (let n = a; keeps && n < b; n++) {
          const pair = level ? 2 : 1;
          const own = fine[level]!.slice((n - a) * block * pair, (n - a + 1) * block * pair);
          const first = n * block;
          this.tiles.set(`${level}/${n}`, blockOf(own, first, own.length / pair));
        }
        continue;
      }
      const size = this.each * REDUCED ** level;
      const into = whole.values[0]!;
      const at = (a * TILE) / size;
      if (this.each > 1) into.set(values, at * this.rows);
      else if (level <= PAIRS) into.set(fine[level]!, at * 2);
      if (level <= PAIRS) continue;
      const below = this.whole.get(level - 1)!.values[0]!;
      for (let i = Math.floor((a * TILE) / size); i < Math.min(count, (b * TILE) / size); i++) {
        let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
        for (let k = i * REDUCED; k < (i + 1) * REDUCED && 2 * k < below.length; k++) {
          if (below[2 * k]! < low) low = below[2 * k]!;
          if (below[2 * k + 1]! > high) high = below[2 * k + 1]!;
        }
        if (low <= high) into.set([low, high], 2 * i);
      }
    }
    this.done.fill(1, a, b);
    for (const key of this.tiles.keys()) {
      if (this.tiles.size <= KEPT) break;
      this.tiles.delete(key);
    }
    if (this.seen.length < SURE && !Number.isNaN(done.typical[0])) this.measure(done);
  }

  /** The height follows what was seen, until there is enough of it. */
  private measure({ typical, ends }: Done): void {
    this.seen.push({ typical, ends });
    const sorted = (pick: (d: Pick<Done, "typical" | "ends">) => number) =>
      this.seen.map(pick).sort((a, b) => a - b);
    const at = (all: number[], share: number) => all[Math.round(share * (all.length - 1))]!;
    this.typical = [
      at(
        sorted((d) => d.typical[0]),
        0.25,
      ),
      at(
        sorted((d) => d.typical[1]),
        0.75,
      ),
    ];
    this.ends = [sorted((d) => d.ends[0])[0]!, sorted((d) => d.ends[1]).at(-1)!];
  }
}

const blockOf = (values: Float32Array, first: number, count: number): Block => ({
  ...{ first, count, times: null, values: [values], bytes: values.byteLength, used: 0 },
});
const blank = (size: number, count: number): Block =>
  blockOf(new Float32Array(size).fill(Number.NaN), 0, count);

const recipeOf = ({ lane, parts }: Planned, isBare: boolean): Recipe => ({
  parts,
  shows: lane.shows as Shows,
  band: (lane.band as [number, number] | null | undefined) ?? BAND,
  high: isBare ? null : (lane.high_pass ?? null),
  low: isBare ? null : (lane.low_pass ?? null),
  notch: isBare ? null : (lane.notch ?? null),
});

/** What a project shows of a recording. */
export class Lanes extends Copy {
  private readonly made: (Made | null)[];
  private readonly beats = new Map<number, Block>();
  private isClosed = false;

  private constructor(
    private readonly source: Copy,
    readonly planned: readonly Planned[],
    made: (Made | null)[],
    /** Whether filters are off, for a look at what was measured. */
    readonly isBare: boolean,
  ) {
    const shown = planned.filter((p) => !p.problem);
    const channels = shown.map((p, i) => channelOf(p, i, source, made[i]!, isBare));
    const clocks = made.map((m) =>
      m
        ? { count: m.levels[0]!.count, step: m.step * m.each, gap: null, levels: m.levels }
        : { count: 0, step: null, gap: PAUSE, levels: [{ at: 0, count: 0, block: 1 }] },
    );
    super({ axis: source.axis, length: source.length, channels, clocks }, 0, fetch as never);
    this.made = made;
  }

  /** @param before What was shown until now, of which lanes that stay the same are kept. */
  static of(
    source: Copy,
    planned: readonly Planned[],
    workshop: Workshop,
    { isBare = false, before = null as Copy | null } = {},
  ): Lanes {
    const known = new Map(
      (before instanceof Lanes ? before.made : []).flatMap((m) =>
        m ? [[JSON.stringify(m.recipe), m]] : [],
      ),
    );
    const made = planned
      .filter((p) => !p.problem)
      .map((p) => {
        if (p.lane.shows === "rate") return null;
        const recipe = recipeOf(p, isBare);
        return known.get(JSON.stringify(recipe)) ?? new Made(source, recipe, workshop);
      });
    return new Lanes(source, planned, made, isBare);
  }

  override close(): void {
    super.close();
    this.isClosed = true;
  }

  override there(clock: Clock, level: number, from: number, to: number): Block[] | null {
    const made = this.made[clock.index];
    if (made) return made.there(level, from, to);
    const beats = this.beats.get(clock.index);
    return beats?.count ? [beats] : [];
  }

  override isWhole(clock: Clock, level: number, from: number, to: number): boolean {
    return this.made[clock.index]?.isWhole(level, from, to) ?? true;
  }

  override load(clock: Clock, level: number, from: number, to: number): Promise<void> {
    return this.fetchLane(clock.index, level, from, to, true);
  }

  private async fetchLane(n: number, level: number, from: number, to: number, isUrgent: boolean) {
    const made = this.made[n];
    if (!made) return;
    await made.load(level, from, to, isUrgent);
    const channel = this.channels[n]!;
    if (!channel.picture) {
      channel.typical = made.typical;
      [channel.low, channel.high] = made.ends;
      const span = made.typical[1] - made.typical[0];
      // Some files say µV and hold volts. A scale for µV would show a flat line.
      if (channel.apart && span > 0 && span < channel.apart / 5000) {
        channel.fixed = undefined;
        channel.apart = undefined;
      }
    }
    this.onLoad();
  }

  /** Makes the coarse levels of all lanes, from all over the recording at first. */
  async sweep(): Promise<void> {
    const { clocks, channels } = this.source;
    const used = new Set(
      this.planned.flatMap((p) => p.parts.map((c) => channels[c.channel]!.clock)),
    );
    const size = [...used].reduce((sum, n) => sum + clocks[n]!.count * clocks[n]!.entry(0), 0);
    if (size > MOST || this.isClosed) return;
    for (const start of ORDER)
      for (let run = start; ; run += ORDER.length) {
        const some = this.made.flatMap((m, n) => {
          if (!m) return [];
          const level = m.levels.length - 1;
          const by = (RUN * TILE) / (m.each * REDUCED ** level);
          const [from, to] = [Math.floor(run * by), Math.ceil((run + 1) * by)];
          return from < m.levels[level]!.count ? [{ n, level, from, to }] : [];
        });
        if (!some.length) break;
        await Promise.all(some.map((s) => this.fetchLane(s.n, s.level, s.from, s.to, false)));
        if (this.isClosed) return;
      }
  }

  /** The strength of each frequency over time, for a lane that shows a picture of them. */
  pictureOf(clock: Clock): { values: Float32Array; rows: number; typical: [number, number] } {
    const { rows, typical } = this.made[clock.index]!;
    return { values: this.there(clock, 0, 0, 1)![0]!.values[0]!, rows, typical };
  }

  /** The heart rate, from the moments that are labeled. */
  setBeats(segments: readonly Segment[]): void {
    for (const [n, { lane }] of this.planned.filter((p) => !p.problem).entries()) {
      if (lane.shows !== "rate") continue;
      const of = new Set(lane.classes);
      const at = segments
        .filter((s) => s.start === s.end && (!of.size || of.has(s.label.class_id)))
        .map((s) => s.start);
      // Two labels at the same moment are one beat.
      const beats = at.filter((ms, i) => !i || ms - at[i - 1]! > 1);
      const times = Float64Array.from(beats.slice(1));
      const values = Float32Array.from(times, (ms, i) => 60_000 / (ms - beats[i]!));
      const clock = this.clocks[n]!;
      clock.count = clock.levels[0]!.count = clock.levels[0]!.block = values.length;
      this.beats.set(n, { ...blockOf(values, 0, values.length), times });
      if (!values.length) continue;
      const sorted = values.slice().sort();
      const share = (of: number) => sorted[Math.round(of * (sorted.length - 1))]!;
      const typical: [number, number] = [share(0.02) - 5, share(0.98) + 5];
      Object.assign(this.channels[n]!, { low: share(0) - 5, high: share(1) + 5, typical });
    }
  }
}

function channelOf(
  { lane, parts, unit, found }: Planned,
  clock: number,
  source: Copy,
  made: Made | null,
  isBare: boolean,
): Channel {
  const { scale } = lane;
  // What is filtered from below lies around zero. The rest stays as far from it as it was.
  const isLevel = lane.shows === "line" && (isBare || !lane.high_pass);
  const offset = isLevel
    ? parts.reduce((sum, p) => sum + p.weight * source.channels[p.channel]!.offset, 0)
    : 0;
  const ends = made?.ends ?? [40, 120];
  const channel: Channel = {
    name: lane.name,
    unit:
      unit && (lane.shows === "power" ? `${unit}²` : lane.shows === "change" ? `${unit}/s` : unit),
    clock,
    offset,
    low: ends[0],
    high: ends[1],
    typical: made?.typical ?? [40, 120],
    // A label on a lane names one channel and its reference, but not all electrodes of an average.
    of: parts.slice(0, parts.length > 3 ? 1 : 3).map((p) => source.channels[p.channel]!.name),
    found,
    filters: isBare ? "" : filtersOf(lane),
    size: lane.size ?? 1,
    color: lane.color ?? null,
    isRough: lane.shows !== "line" && lane.shows !== "change",
  };
  if (lane.shows === "spectrogram") {
    const [low, high] = (lane.band as [number, number] | null) ?? BAND;
    return { ...channel, unit: "Hz", low, high, typical: [low, high], picture: true };
  }
  if (typeof scale === "number") {
    channel.fixed = [-scale, scale];
    channel.apart = scale;
    channel.floats = isBare && !!lane.high_pass;
  } else if (scale) channel.fixed = scale as [number, number];
  return channel;
}
