/**
 * Reads the copy of a recording that the server makes: the samples, and coarser levels with the
 * lowest and highest value of every 8, 64, 512 ... samples. Only what is on screen is fetched, at the
 * level that has about one bucket for each pixel. The layout is in the docstring of
 * openannotate_server.media.
 */
import type { Schemas } from "@/api/client";
import { prepare, prepared } from "../ahead";

export const REDUCED = 8; // samples, or buckets of the level below, in a bucket
const FIRST = 768 * 1024; // bytes asked for at once: the header, and the overview of most files
const KEPT = 256 * 1024 * 1024; // bytes of blocks that stay in memory
const TOGETHER = 4 * 1024 * 1024; // neighboring blocks are fetched in one request up to this size

export interface Level {
  at: number;
  count: number;
  block: number;
}
interface HeaderClock {
  count: number;
  step: number | null;
  gap: number | null;
  levels: Level[];
}
export type Axis = Schemas["Axis"];
export interface Channel {
  name: string;
  unit: string | null;
  clock: number;
  offset: number;
  low: number;
  high: number;
  typical: [number, number];

  // The rest is known only of the lanes of a project, see derived.ts.
  /** The channels of the recording that it is made of, by name: what labels on it are about. */
  of?: string[];
  /** What it was made of, when its name does not say that. */
  found?: string | null;
  /** In words, such as "0.3 to 35 Hz". */
  filters?: string;
  size?: number;
  color?: string | null;
  /** The values at its lower and upper edge that the project wants. */
  fixed?: [number, number];
  /** How far two thin lines lie apart. */
  apart?: number;
  /** It lies anywhere while filters are off, so its height is around what is in view. */
  floats?: boolean;
  /** It has far fewer values than were measured, so edges of labels do not go by them. */
  isRough?: boolean;
  /** It shows how strong each frequency is, and has no values. */
  picture?: boolean;
}
/** The channels of the recording that a line is about. */
export const sourcesOf = (channel: Channel): string[] => channel.of ?? [channel.name];
interface Header {
  axis: Axis;
  length: number;
  clocks: HeaderClock[];
  channels: Channel[];
}

/** Buckets or samples that lie together in the file, for all channels of a clock. */
export interface Block {
  first: number;
  count: number;
  /** When samples were taken, or when buckets begin and end, for a clock that is not regular. */
  times: Float64Array | null;
  /** One for each channel of the clock: values, or pairs of the lowest and the highest. */
  values: Float32Array[];
  bytes: number;
  used: number;
}

/** A way to get bytes of the file from one place to another. */
type Fetch = (from: number, to: number, signal?: AbortSignal) => Promise<Response>;

export class Clock {
  /** Its channels, as numbers in the list of all channels. */
  readonly members: number[] = [];
  count: number;
  readonly step: number | null;
  readonly gap: number | null;
  readonly levels: Level[];

  constructor(
    readonly index: number,
    header: HeaderClock,
  ) {
    this.count = header.count;
    this.step = header.step;
    this.gap = header.gap;
    this.levels = header.levels;
  }
  get coarsest(): number {
    return this.levels.length - 1;
  }
  /** Bytes of one entry, for all channels. */
  entry(level: number): number {
    const each = level ? 8 : 4;
    return each * this.members.length + (this.step === null ? 2 * each : 0);
  }
}

export class Copy {
  readonly clocks: Clock[];
  readonly channels: Channel[];
  readonly axis: Axis;
  readonly length: number;
  /** Told when blocks arrived. */
  onLoad: () => void = () => {};
  /** Told when the server stopped answering, and with null when it answers again. */
  onTrouble: (error: Error | null) => void = () => {};
  private readonly blocks = new Map<string, Block>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly stop = new AbortController();
  private tick = 0;
  private held = 0;

  constructor(
    header: Header,
    /** Where the levels begin in the file. */
    private readonly base: number,
    private readonly fetch: Fetch,
  ) {
    this.axis = header.axis;
    this.length = header.length;
    this.channels = header.channels;
    this.clocks = header.clocks.map((c, i) => new Clock(i, c));
    header.channels.forEach((c, i) => {
      this.clocks[c.clock]!.members.push(i);
    });
  }

  static async open(fetch: Fetch, signal?: AbortSignal): Promise<Copy> {
    const response = await fetch(0, FIRST, signal);
    let bytes = await response.arrayBuffer();
    const view = new DataView(bytes);
    if (new TextDecoder().decode(bytes.slice(0, 4)) !== "OATS")
      throw new Error("This is no copy of a time series");
    const base = 8 + view.getUint32(4, true);
    // Hundreds of channels with long names need more than was asked for.
    if (base > bytes.byteLength) bytes = await (await fetch(0, base + FIRST, signal)).arrayBuffer();
    const header = JSON.parse(
      new TextDecoder().decode(new Uint8Array(bytes, 8, base - 8)),
    ) as Header;
    const copy = new Copy(header, base, fetch);
    copy.seed(bytes);
    await Promise.all(copy.clocks.map((c) => copy.load(c, c.coarsest, 0, Infinity)));
    return copy;
  }

  close(): void {
    this.stop.abort();
    this.onLoad = () => {};
    this.onTrouble = () => {};
  }

  /** The whole file is here when it is small, or when the storage does not send parts. */
  private seed(bytes: ArrayBuffer): void {
    for (const clock of this.clocks)
      clock.levels.forEach((level, n) => {
        const size = level.block * clock.entry(n);
        for (let first = 0; first < level.count; first += level.block) {
          const at = this.base + level.at + (first / level.block) * size;
          const length = Math.min(level.block, level.count - first) * clock.entry(n);
          if (at + length > bytes.byteLength) break;
          this.keep(clock, n, first, bytes.slice(at, at + length));
        }
      });
  }

  private keep(clock: Clock, level: number, first: number, bytes: ArrayBuffer, at = 0): void {
    const { block, count: all } = clock.levels[level]!;
    const count = Math.min(block, all - first);
    const pair = level ? 2 : 1;
    let from = at;
    let times: Float64Array | null = null;
    if (clock.step === null) {
      times = new Float64Array(bytes, from, count * pair);
      from += times.byteLength;
    }
    const values = clock.members.map(() => {
      const part = new Float32Array(bytes, from, count * pair);
      from += part.byteLength;
      return part;
    });
    const size = from - at;
    this.blocks.set(`${clock.index}/${level}/${first}`, {
      first,
      count,
      times,
      values,
      bytes: size,
      used: ++this.tick,
    });
    this.held += size;
    if (this.held > KEPT) this.forget();
  }

  /** Drops what was not looked at for the longest time. The overviews stay. */
  private forget(): void {
    const old = [...this.blocks]
      .filter(([key]) => {
        const [clock, level] = key.split("/").map(Number) as [number, number];
        return level !== this.clocks[clock]!.coarsest;
      })
      .sort((a, b) => a[1].used - b[1].used);
    for (const [key, { bytes }] of old) {
      if (this.held < KEPT * 0.75) break;
      this.blocks.delete(key);
      this.held -= bytes;
    }
  }

  /** The blocks with some entries, or null when one of them is not there yet. */
  there(clock: Clock, level: number, from: number, to: number): Block[] | null {
    const { block, count } = clock.levels[level]!;
    const found: Block[] = [];
    const end = Math.min(to, count);
    for (let first = Math.floor(Math.max(0, from) / block) * block; first < end; first += block) {
      const one = this.blocks.get(`${clock.index}/${level}/${first}`);
      if (!one) return null;
      one.used = ++this.tick;
      found.push(one);
    }
    return found;
  }

  /** Whether what is there is all there is. Lanes of a project are made piece by piece. */
  isWhole(_clock: Clock, _level: number, _from: number, _to: number): boolean {
    return true;
  }

  /** Fetches the blocks with some entries, neighbors in one request. */
  async load(
    clock: Clock,
    level: number,
    from: number,
    to: number,
    signal = this.stop.signal,
  ): Promise<void> {
    const { block, count, at } = clock.levels[level]!;
    const entry = clock.entry(level);
    const waiting: Promise<void>[] = [];
    let run: number[] = [];
    const send = () => {
      if (!run.length) return;
      const firsts = run;
      run = [];
      const start = this.base + at + firsts[0]! * entry;
      const end = this.base + at + Math.min(firsts.at(-1)! + block, count) * entry;
      const keys = firsts.map((first) => `${clock.index}/${level}/${first}`);
      const request = this.bytes(start, end, signal)
        .then((bytes) => {
          firsts.forEach((first) => {
            this.keep(clock, level, first, bytes, (first - firsts[0]!) * entry);
          });
        })
        .finally(() => {
          for (const key of keys) this.loading.delete(key);
          this.onLoad();
        });
      request.catch(() => {}); // whoever waits for it hears about it
      for (const key of keys) this.loading.set(key, request);
      waiting.push(request);
    };
    const end = Math.min(to, count);
    for (let first = Math.floor(Math.max(0, from) / block) * block; first < end; first += block) {
      const key = `${clock.index}/${level}/${first}`;
      const known = this.loading.get(key);
      if (known) waiting.push(known);
      if (known || this.blocks.has(key)) {
        send();
        continue;
      }
      run.push(first);
      if (run.length * block * entry >= TOGETHER) send();
    }
    send();
    await Promise.all(waiting);
  }

  private async bytes(from: number, to: number, signal: AbortSignal): Promise<ArrayBuffer> {
    for (let i = 0; ; i++) {
      try {
        const response = await this.fetch(from, to, signal);
        const bytes = await response.arrayBuffer();
        this.onTrouble(null);
        return response.status === 200 ? bytes.slice(from, to) : bytes;
      } catch (error) {
        if (signal.aborted) throw error;
        if (i) this.onTrouble(error as Error);
        if (i === 6) throw error;
        await new Promise((done) => setTimeout(done, 400 * 2 ** i));
      }
    }
  }

  // --- Times ----------------------------------------------------------------------------------

  /**
   * Which entries of a level lie between two times: from the first that ends after `from` to before
   * the first that begins at `to` or later. For irregular clocks it is found in the overview, and in
   * finer levels as far as they are there, so it can be a little more than asked for.
   */
  range(clock: Clock, level: number, from: number, to: number): [number, number] {
    const size = REDUCED ** level;
    const { count } = clock.levels[level]!;
    if (clock.step !== null) {
      const first = Math.floor(from / clock.step / size + 1e-9);
      const last = Math.ceil(to / clock.step / size - 1e-9);
      return [Math.max(0, Math.min(count, first)), Math.max(0, Math.min(count, last))];
    }
    let [a, b] = [0, clock.levels[clock.coarsest]!.count];
    for (let n = clock.coarsest; n >= level; n--) {
      if (n < clock.coarsest) {
        a *= REDUCED;
        b = Math.min(b * REDUCED, clock.levels[n]!.count);
      }
      const blocks = this.there(clock, n, a, b);
      if (!blocks) {
        const by = REDUCED ** (n - level);
        return [a * by, Math.min(b * by, count)];
      }
      [a, b] = narrowed(blocks, n ? 2 : 1, from, to, a, b);
    }
    return [a, b];
  }

  /** When a sample was taken, or null while that is not known. */
  timeAt(clock: Clock, index: number): number | null {
    if (clock.step !== null) return index * clock.step;
    const [block] = this.there(clock, 0, index, index + 1) ?? [];
    return block?.times?.[index - block.first] ?? null;
  }

  /** The time of the sample next to a time, as far as it is known. */
  nearest(clock: Clock, ms: number): number {
    const at = Math.max(0, Math.min(this.length, ms));
    if (clock.step !== null) {
      const last = clock.count - 1;
      // The end of the last sample is where a label can end that goes to the end.
      const n = Math.round(at / clock.step);
      return n > last && at > (last + 0.5) * clock.step ? this.length : n * clock.step;
    }
    for (let level = 0; level <= clock.coarsest; level++) {
      const [a, b] = this.range(clock, level, at, at);
      const blocks = this.there(clock, level, a - 1, b + 1);
      if (!blocks?.length) continue;
      let best = Number.POSITIVE_INFINITY;
      let found = at;
      const pair = level ? 2 : 1;
      for (const { first, count, times } of blocks) {
        const start = Math.max(0, (a - 1 - first) * pair);
        const end = Math.min(count * pair, (b + 2 - first) * pair);
        for (let i = start; i < end; i++) {
          const far = Math.abs(times![i]! - at);
          if (far < best) [best, found] = [far, times![i]!];
        }
      }
      if (best < Number.POSITIVE_INFINITY) return found;
    }
    return at;
  }

  /** What a channel measured at a time: a value, or a low and a high one while only those are here. */
  valueAt(channel: number, ms: number): [number, number] | null {
    const { clock: n, offset } = this.channels[channel]!;
    const clock = this.clocks[n]!;
    const member = clock.members.indexOf(channel);
    for (let level = 0; level <= clock.coarsest; level++) {
      const pair = level ? 2 : 1;
      let index: number;
      if (clock.step !== null) index = Math.round(ms / clock.step);
      else {
        const [a, b] = this.range(clock, level, ms, ms);
        const blocks = this.there(clock, level, a - 1, b + 1);
        if (!blocks?.length) continue;
        index = closest(blocks, pair, ms, Math.max(0, a - 1), b + 1);
      }
      if (clock.step !== null)
        index = Math.floor(Math.min(index, clock.count - 1) / REDUCED ** level);
      const [block] = this.there(clock, level, index, index + 1) ?? [];
      if (!block) continue;
      const i = (index - block.first) * pair;
      const values = block.values[member]!;
      return [values[i]! + offset, values[i + pair - 1]! + offset];
    }
    return null;
  }

  /**
   * One channel from end to end at a level, for searching it: samples, or the middle of buckets.
   * What is missing stays NaN.
   */
  async all(
    channels: number[],
    level: number,
    onProgress: (share: number) => void,
    signal: AbortSignal,
  ): Promise<Float32Array[]> {
    const clock = this.clocks[this.channels[channels[0]!]!.clock]!;
    const { count, block } = clock.levels[level]!;
    const found = channels.map(() => new Float32Array(count));
    const members = channels.map((c) => clock.members.indexOf(c));
    const blocks = Math.max(1, Math.ceil(TOGETHER / (block * clock.entry(level))));
    for (let from = 0; from < count; from += blocks * block) {
      const to = Math.min(count, from + blocks * block);
      let some = this.there(clock, level, from, to);
      if (!some || !this.isWhole(clock, level, from, to)) {
        await this.load(clock, level, from, to);
        some = this.there(clock, level, from, to);
      }
      if (signal.aborted) throw signal.reason;
      for (const { first, values } of some ?? [])
        members.forEach((member, i) => {
          const part = values[member]!;
          if (!level) found[i]!.set(part, first);
          for (let k = 0; level && k < part.length / 2; k++)
            found[i]![first + k] = (part[2 * k]! + part[2 * k + 1]!) / 2;
        });
      onProgress(to / count);
    }
    return found;
  }

  /** The times of all entries of a level, for clocks that are not regular. */
  async times(clock: Clock, level: number): Promise<Float64Array | null> {
    if (clock.step !== null) return null;
    const { count } = clock.levels[level]!;
    const times = new Float64Array(count);
    for (let at = 0; at < count; at += clock.levels[level]!.block) {
      if (!this.there(clock, level, at, at + 1)) await this.load(clock, level, at, at + 1);
      const [block] = this.there(clock, level, at, at + 1)!;
      for (let i = 0; i < block!.count; i++)
        times[block!.first + i] = block!.times![i * (level ? 2 : 1)]!;
    }
    return times;
  }
}

/** The entries between two times, among blocks that hold the entries from a to b. */
function narrowed(
  blocks: Block[],
  pair: number,
  from: number,
  to: number,
  a: number,
  b: number,
): [number, number] {
  const at = (i: number, end: boolean) => {
    const block = blocks[Math.floor((i - blocks[0]!.first) / blocks[0]!.count)]!;
    return block.times![(i - block.first) * pair + (end ? pair - 1 : 0)]!;
  };
  const search = (test: (i: number) => boolean) => {
    let [low, high] = [a, b];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (test(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  const first = search((i) => at(i, true) >= from);
  return [
    first,
    Math.max(
      first,
      search((i) => at(i, false) >= to),
    ),
  ];
}

function closest(blocks: Block[], pair: number, ms: number, a: number, b: number): number {
  let best = a;
  let far = Number.POSITIVE_INFINITY;
  for (const { first, count, times } of blocks)
    for (let i = Math.max(first, a); i < Math.min(first + count, b); i++) {
      const at = (i - first) * pair;
      const from = Math.max(times![at]! - ms, ms - times![at + pair - 1]!, 0);
      if (from < far) [best, far] = [i, from];
    }
  return best;
}

// --- Opening -----------------------------------------------------------------------------------

const fetcher =
  (url: string): Fetch =>
  async (from, to, signal) => {
    const range = `bytes=${from}-${to - 1}`;
    const response = await fetch(url, { headers: { range }, signal });
    if (!response.ok) throw new Error(`The server answered ${response.status}`);
    return response;
  };

/** Loads the beginning of what comes next. */
export function prepareCopy(url: string): void {
  prepare(
    "series",
    url,
    () => {
      const stop = new AbortController();
      const copy = Copy.open(fetcher(url), stop.signal);
      copy.catch(() => {}); // whoever opens it hears about it
      return { copy, stop };
    },
    ({ copy, stop }) => {
      stop.abort();
      void copy.then(
        (c) => c.close(),
        () => {},
      );
    },
  );
}

/** Opens the copy at an address, or goes on with what was prepared. */
export const openCopy = (url: string): Promise<Copy> =>
  prepared<{ copy: Promise<Copy> }>("series", url)?.copy ?? Copy.open(fetcher(url));
