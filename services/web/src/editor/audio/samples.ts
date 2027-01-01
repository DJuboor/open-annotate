/**
 * The sound itself, for the spectrogram, for looking at single periods, and for playing it slowly.
 *
 * What browsers can play and hold is decoded here at once. Hours, and sounds too high for them, are
 * asked from the server, only the parts that somebody looks at.
 */
export interface Sound {
  /** Samples a second. */
  readonly rate: number;
  /** Each channel by itself, when somebody needs them and they are at hand. */
  readonly channels: readonly Sound[];
  /** The highest value there is, where all of the sound is at hand. */
  readonly loudest?: number;
  /**
   * Pieces of the sound, one after the other, silent before its beginning and after its end.
   *
   * @param every Samples from the start of a piece to that of the next, also with decimals.
   */
  read(
    start: number,
    length: number,
    count?: number,
    every?: number,
  ): Promise<Float32Array<ArrayBuffer>>;
  /**
   * Like Peaks.columns, exact at every zoom. False while the sound is not at hand.
   *
   * @param high What the stored waveform says for the same columns, which tells how high to draw.
   */
  columns(from: number, perColumn: number, low: Float32Array, high: Float32Array): boolean;
}

/** More than this is not decoded at once: 30 minutes at 32,000 samples a second. */
const MOST = 30 * 60 * 32_000;
const RATE = 32_000; // where the server does not say how many there are
const [LEAST_RATE, MOST_RATE] = [8000, 48_000]; // what browsers decode without loss

/** Opens the sound of a task. The preview of a schema has no task, only the file. */
export async function openSound(
  taskId: string | null,
  file: string,
  duration: number,
  apart: boolean,
  signal: AbortSignal,
  redraw: () => void,
): Promise<Sound> {
  const path = `/api/v1/tasks/${taskId}/sound`;
  const answer = taskId ? await fetch(new Request(path, { signal })) : null;
  const rate = answer?.ok ? Number(answer.headers.get("x-sample-rate")) : 0;
  const isPlain = !rate || (rate >= LEAST_RATE && rate <= MOST_RATE);
  if (isPlain && (duration / 1000) * (rate || RATE) <= MOST)
    try {
      return await Samples.load(file, signal, apart, rate || RATE);
    } catch (error) {
      if (!rate || signal.aborted) throw error;
    }
  if (!rate) throw new Error(`The sound answered ${answer?.status}`);
  return new Stream(path, rate, signal, redraw);
}

/** All of a recording. */
export class Samples implements Sound {
  constructor(
    readonly values: Float32Array<ArrayBuffer>,
    readonly channels: readonly Samples[] = [],
    readonly rate = RATE,
  ) {
    center(values);
  }

  static async load(
    url: string,
    signal: AbortSignal,
    apart: boolean,
    rate: number,
  ): Promise<Samples> {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`The file answered ${response.status}`);
    const context = new OfflineAudioContext(1, 1, rate);
    const sound = await context.decodeAudioData(await response.arrayBuffer());
    const fits = sound.length * sound.numberOfChannels <= MOST;
    const channels = Array.from({ length: apart && fits ? sound.numberOfChannels : 0 }, (_, c) => {
      return new Samples(sound.getChannelData(c), [], rate);
    });
    const values = channels.length ? sound.getChannelData(0).slice() : sound.getChannelData(0);
    for (let c = 1; c < sound.numberOfChannels; c++) {
      const channel = sound.getChannelData(c);
      for (let i = 0; i < values.length; i++) values[i] = values[i]! + channel[i]!;
    }
    if (sound.numberOfChannels > 1)
      for (let i = 0; i < values.length; i++) values[i] = values[i]! / sound.numberOfChannels;
    return new Samples(values, channels, rate);
  }

  async read(start: number, length: number, count = 1, every = 0) {
    return piecesOf(start, length, count, every, (from, to) => this.values.subarray(from, to));
  }

  get loudest(): number {
    this.most ??= this.values.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
    return this.most;
  }
  private most?: number;

  /** Lets the loud parts fill the height, by 256 times at most, as the stored waveform does. */
  private get gain(): number {
    this.scaled ??= 1 / Math.max(1 / 256, quantileOfPeaks(this.values, this.rate));
    return this.scaled;
  }
  private scaled?: number;

  columns(from: number, perColumn: number, low: Float32Array, high: Float32Array): boolean {
    const step = (perColumn * this.rate) / 1000;
    outline(this.values, (from * this.rate) / 1000, step, low, high, () => this.gain);
    return true;
  }
}

const BLOCK = 1 << 17; // samples that are asked for at once, 2.7 s at 48,000 a second
const MOST_BLOCKS = 128; // that are kept, which are 64 MB
const SPREAD = 16; // blocks. Pieces of a longer part are asked for without what is between them
const CLOSE = 4; // blocks that the waveform may ask for

/** A recording on the server, of which the parts in sight are at hand. */
export class Stream implements Sound {
  readonly channels: readonly Sound[] = [];
  private readonly blocks = new Map<number, Float32Array | Promise<Float32Array>>();

  constructor(
    private readonly path: string,
    readonly rate: number,
    private readonly signal: AbortSignal,
    private readonly redraw: () => void,
    private readonly channel: number | null = null,
  ) {}

  /** One channel alone. */
  only(channel: number): Stream {
    return new Stream(this.path, this.rate, this.signal, this.redraw, channel);
  }

  private async ask(asked: Record<string, number>): Promise<Float32Array<ArrayBuffer>> {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(asked)) query.set(name, String(value));
    if (this.channel !== null) query.set("channel", String(this.channel));
    const response = await fetch(new Request(`${this.path}?${query}`, { signal: this.signal }));
    if (!response.ok) throw new Error(`The sound answered ${response.status}`);
    const scale = Number(response.headers.get("x-loudest")) / 32_767;
    const values = new Int16Array(await response.arrayBuffer());
    return Float32Array.from(values, (v) => v * scale);
  }

  private block(n: number): Float32Array | Promise<Float32Array> {
    let found = this.blocks.get(n);
    this.blocks.delete(n);
    found ??= this.ask({ start: n * BLOCK, length: BLOCK }).then(
      (values) => {
        if (this.blocks.has(n)) this.blocks.set(n, values);
        this.redraw();
        return values;
      },
      (error) => {
        this.blocks.delete(n); // asked for again when somebody looks the next time
        throw error;
      },
    );
    this.blocks.set(n, found); // the last ones are those used last
    const [oldest] = this.blocks.keys();
    if (this.blocks.size > MOST_BLOCKS) this.blocks.delete(oldest!);
    return found;
  }

  async read(start: number, length: number, count = 1, every = 0) {
    const span = (count - 1) * every + length;
    if (span > SPREAD * BLOCK && count > 1 && every > length) {
      const from = Math.round(start);
      const before = Math.max(0, Math.ceil(-from / every)); // pieces that begin before the sound
      const step = Math.floor(every);
      const values = await this.ask({
        start: from + before * step,
        length,
        count: count - before,
        every: step,
      });
      const all = new Float32Array(count * length);
      all.set(values, before * length);
      return all;
    }
    const first = Math.max(0, Math.floor(start / BLOCK));
    const last = Math.floor((start + span) / BLOCK);
    const blocks = await Promise.all(
      Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => this.block(first + i)),
    );
    return piecesOf(start, length, count, every, (from, to) => {
      const found = new Float32Array(to - from);
      for (let at = from; at < to; ) {
        const n = Math.floor(at / BLOCK);
        const end = Math.min(to, (n + 1) * BLOCK);
        found.set(blocks[n - first]!.subarray(at - n * BLOCK, end - n * BLOCK), at - from);
        at = end;
      }
      return found;
    });
  }

  columns(from: number, perColumn: number, low: Float32Array, high: Float32Array): boolean {
    const step = (perColumn * this.rate) / 1000;
    const start = (from * this.rate) / 1000;
    const first = Math.max(0, Math.floor(start / BLOCK));
    const last = Math.floor((start + low.length * step + 1) / BLOCK);
    if (last - first >= CLOSE) return false;
    const values = new Float32Array((last - first + 1) * BLOCK);
    for (let n = first; n <= last; n++) {
      const block = this.block(n);
      if (block instanceof Promise) {
        block.catch(() => {});
        return false;
      }
      values.set(block, (n - first) * BLOCK);
    }
    center(values);
    // As high as the stored waveform is at its loudest here.
    const wanted = Math.max(...high);
    outline(values, start - first * BLOCK, step, low, high, (loudest) => wanted / (loudest || 1));
    return true;
  }
}

function piecesOf(
  start: number,
  length: number,
  count: number,
  every: number,
  take: (from: number, to: number) => Float32Array,
): Float32Array<ArrayBuffer> {
  const pieces = new Float32Array(count * length);
  for (let i = 0; i < count; i++) {
    const at = Math.round(start + i * every);
    const from = Math.max(0, at);
    if (at + length > from) pieces.set(take(from, at + length), i * length + from - at);
  }
  return pieces;
}

/** Takes out the offset that some recorders add, which would be all there is to see of a quiet one. */
function center(values: Float32Array): void {
  // The middle half of some of the values, so that a bang does not count.
  const every = 2 * Math.floor(values.length / 8192) + 1;
  const some = Float32Array.from({ length: Math.ceil(values.length / every) }, (_, i) => values[i * every]!).sort(); // biome-ignore format: one thought
  const middle = some.subarray(Math.floor(some.length / 4), Math.ceil((some.length * 3) / 4));
  const offset = middle.reduce((sum, value) => sum + value, 0) / (middle.length || 1);
  if (offset) for (let i = 0; i < values.length; i++) values[i] = values[i]! - offset;
}

/** The lowest and highest value of each column, from a position in the samples on. */
function outline(
  values: Float32Array,
  first: number,
  step: number,
  low: Float32Array,
  high: Float32Array,
  gainFor: (loudest: number) => number,
): void {
  const at = (position: number) => {
    const i = Math.floor(position);
    return (values[i] ?? 0) + ((values[i + 1] ?? 0) - (values[i] ?? 0)) * (position - i);
  };
  let left = at(first);
  let loudest = 0;
  for (let c = 0; c < low.length; c++) {
    const start = first + c * step;
    const right = at(start + step);
    let min = Math.min(left, right);
    let max = Math.max(left, right);
    const last = Math.min(values.length - 1, Math.floor(start + step));
    for (let i = Math.max(0, Math.ceil(start)); i <= last; i++) {
      const value = values[i]!;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    low[c] = min;
    high[c] = max;
    loudest = Math.max(loudest, max, -min);
    left = right;
  }
  const gain = gainFor(loudest);
  for (let c = 0; c < low.length; c++) {
    low[c] = Math.max(-1, low[c]! * gain);
    high[c] = Math.min(1, high[c]! * gain);
  }
}

/** How loud the loud parts are: nearly the highest value of the pieces of 20 ms. */
function quantileOfPeaks(values: Float32Array, rate: number): number {
  const piece = rate / 50;
  const peaks = new Float32Array(Math.ceil(values.length / piece));
  values.forEach((v, i) => {
    const at = Math.floor(i / piece);
    if (Math.abs(v) > peaks[at]!) peaks[at] = Math.abs(v);
  });
  return peaks.sort()[Math.floor(0.997 * (peaks.length - 1))] ?? 0;
}
