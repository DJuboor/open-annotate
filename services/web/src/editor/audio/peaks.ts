/**
 * The waveform that the server measured: the lowest and highest value of every 20 ms. It draws
 * the recording, and tells where it is quiet, so that edges can snap to where sounds begin.
 */
import type { Range } from "./segments";

const BIN = 20; // ms
const MUCH = 0.07; // of the way from the quietest to the loudest, from where on something is heard
// Somebody's own microphone has little else on it, so more counts, unless another one of them
// hears the same much louder. These found 94 % of the turns in ten minutes of a meeting.
const LITTLE = 0.02;
const LOUDER = 4;
const FAINT = 80; // ms that words begin before and end after what is loud enough there

export class Peaks {
  readonly duration: number;
  /** Multiplies the values so that the loud parts fill the height, also in quiet recordings. */
  readonly gain: number;
  /** Where there is sound. Pauses inside a phrase are part of it. */
  readonly sounds: Range[];
  /** Where sound begins and ends, with every short pause, in order. */
  private readonly borders: { at: number; begins: boolean }[];
  private readonly loudness: Uint8Array;

  /**
   * The waveforms in a file: that of everything together, and when channels differ, each of them.
   *
   * @param duration Of the recording, in ms, which tells how many there are.
   */
  static read(values: Int8Array, duration: number): { together: Peaks; channels: Peaks[] } {
    const count = Math.max(1, Math.round(values.length / 2 / Math.max(1, duration / BIN)));
    const size = Math.floor(values.length / count);
    const parts = Array.from({ length: count }, (_, i) =>
      values.subarray(i * size, (i + 1) * size),
    );
    const own = parts.slice(1);
    const channels = own.map(
      (part) =>
        new Peaks(
          part,
          own.filter((o) => o !== part),
        ),
    );
    return { together: new Peaks(parts[0]!), channels };
  }

  /** @param others The other channels, when this is one of several. */
  constructor(
    private readonly values: Int8Array,
    others: readonly Int8Array[] = [],
  ) {
    const count = values.length >> 1;
    this.duration = count * BIN;
    this.loudness = new Uint8Array(count);
    const histogram = new Uint32Array(129);
    for (let i = 0; i < count; i++) {
      const loud = loudest(values, i);
      this.loudness[i] = loud;
      histogram[loud]!++;
    }
    const quantile = (share: number) => {
      let seen = 0;
      return histogram.findIndex((n) => {
        seen += n;
        return seen >= share * count;
      });
    };
    const top = Math.max(2, quantile(0.997));
    this.gain = 1 / top;
    const floor = quantile(0.1);
    // Quiet is close to the quietest tenth. When all is about as loud, nothing is quiet.
    const quiet = Math.max(2, floor * 1.5, floor + (others.length ? LITTLE : MUCH) * (top - floor));
    const loud = top <= 2 ? 3 : quiet < top ? quiet : 0;
    const own = this.loudness.map((v, i) =>
      others.some((o) => loudest(o, i) > LOUDER * v) ? 0 : v,
    );
    const whole = (found: Range[]) =>
      others.length ? withFaint(found, this.loudness.length * BIN) : found;
    this.sounds = whole(parts(own, loud, 400, 120));
    this.borders = whole(parts(own, loud, 60, 40)).flatMap(({ start, end }) => [
      { at: start, begins: true },
      { at: end, begins: false },
    ]);
  }

  /** The closest place where sound begins or ends. */
  border(ms: number, within: number, begins?: boolean): number | null {
    let low = 0;
    let high = this.borders.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.borders[middle]!.at < ms - within) low = middle + 1;
      else high = middle;
    }
    let best: number | null = null;
    for (let i = low; i < this.borders.length && this.borders[i]!.at <= ms + within; i++) {
      const border = this.borders[i]!;
      if (begins !== undefined && border.begins !== begins) continue;
      if (best === null || Math.abs(border.at - ms) < Math.abs(best - ms)) best = border.at;
    }
    return best;
  }

  /** The middle of the quietest place near by, such as a short pause between two words. */
  quietest(ms: number, within: number): number {
    const from = Math.max(0, Math.floor((ms - within) / BIN));
    const to = Math.min(this.loudness.length - 1, Math.floor((ms + within) / BIN));
    let best = ms;
    let least = Number.POSITIVE_INFINITY;
    for (let i = from; i <= to; i++) {
      const around = (k: number) => this.loudness[k] ?? 0;
      const at = (i + 0.5) * BIN;
      // Of places that are equally quiet, the closest.
      const loud =
        around(i - 1) + 2 * around(i) + around(i + 1) + Math.abs(at - ms) / (within + 1) / 2;
      if (loud < least) [least, best] = [loud, at];
    }
    return Math.round(best);
  }

  /** The lowest and highest value in each column of a drawing, from -1 to 1. */
  columns(from: number, perColumn: number, low: Float32Array, high: Float32Array): void {
    const { values, gain } = this;
    const count = values.length >> 1;
    for (let c = 0; c < low.length; c++) {
      const start = (from + c * perColumn) / BIN;
      const end = start + perColumn / BIN;
      let min = 0;
      let max = 0;
      if (perColumn < BIN) {
        // Between the middles of two values, so that a close look is not a staircase.
        const i = Math.floor(start - 0.5);
        const share = start - 0.5 - i;
        const at = (k: number, side: number) => (k < 0 || k >= count ? 0 : values[2 * k + side]!);
        min = at(i, 0) * (1 - share) + at(i + 1, 0) * share;
        max = at(i, 1) * (1 - share) + at(i + 1, 1) * share;
      } else {
        const last = Math.min(count, Math.ceil(end));
        for (let i = Math.max(0, Math.floor(start)); i < last; i++) {
          if (values[2 * i]! < min) min = values[2 * i]!;
          if (values[2 * i + 1]! > max) max = values[2 * i + 1]!;
        }
      }
      low[c] = Math.max(-1, min * gain);
      high[c] = Math.min(1, max * gain);
    }
  }
}

const loudest = (values: Int8Array, i: number): number =>
  Math.max(-values[2 * i]!, values[2 * i + 1]!);

/** Parts at least this loud, joined over short pauses, without very short ones. */
function parts(loudness: Uint8Array, threshold: number, pause: number, shortest: number): Range[] {
  const found: { start: number; end: number }[] = [];
  loudness.forEach((loud, i) => {
    if (loud < threshold) return;
    const last = found.at(-1);
    if (last && i * BIN - last.end <= pause) last.end = (i + 1) * BIN;
    else found.push({ start: i * BIN, end: (i + 1) * BIN });
  });
  return found.filter((p) => p.end - p.start >= shortest);
}

/** Longer by the faint beginnings and ends of words, but not into each other. */
const withFaint = (found: Range[], duration: number): Range[] =>
  found.map(({ start, end }, i) => ({
    start: Math.max(start - FAINT, (start + (found[i - 1]?.end ?? -start)) / 2),
    end: Math.min(end + FAINT, (end + (found[i + 1]?.start ?? 2 * duration - end)) / 2),
  }));
