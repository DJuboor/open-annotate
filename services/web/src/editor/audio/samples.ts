/**
 * The decoded sound, for the spectrogram and for looking at single periods. Browsers decode only
 * whole files, and two hours would take gigabytes, so long recordings do without.
 */
export const LONGEST = 30 * 60_000;
const RATE = 32_000; // shows everything up to 16 kHz

export class Samples {
  readonly rate = RATE;
  constructor(
    readonly values: Float32Array,
    /** Each channel by itself, when somebody needs them and they are not too long. */
    readonly channels: readonly Samples[] = [],
  ) {}

  static async load(url: string, signal: AbortSignal, apart = false): Promise<Samples> {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`The file answered ${response.status}`);
    const context = new OfflineAudioContext(1, 1, RATE);
    const sound = await context.decodeAudioData(await response.arrayBuffer());
    const fits = sound.duration * 1000 * sound.numberOfChannels <= LONGEST;
    const channels = Array.from({ length: apart && fits ? sound.numberOfChannels : 0 }, (_, c) => {
      return new Samples(sound.getChannelData(c));
    });
    const values = channels.length ? sound.getChannelData(0).slice() : sound.getChannelData(0);
    for (let c = 1; c < sound.numberOfChannels; c++) {
      const channel = sound.getChannelData(c);
      for (let i = 0; i < values.length; i++) values[i] = values[i]! + channel[i]!;
    }
    if (sound.numberOfChannels > 1)
      for (let i = 0; i < values.length; i++) values[i] = values[i]! / sound.numberOfChannels;
    return new Samples(values, channels);
  }

  /** Lets the loud parts fill the height, by 256 times at most, as the stored waveform does. */
  get gain(): number {
    this.scaled ??= 1 / Math.max(1 / 256, quantileOfPeaks(this.values));
    return this.scaled;
  }
  private scaled?: number;

  /** Like Peaks.columns, exact at every zoom. */
  columns(from: number, perColumn: number, low: Float32Array, high: Float32Array): void {
    const { values, gain } = this;
    const step = (perColumn * RATE) / 1000;
    const first = (from * RATE) / 1000;
    const at = (position: number) => {
      const i = Math.floor(position);
      return (values[i] ?? 0) + ((values[i + 1] ?? 0) - (values[i] ?? 0)) * (position - i);
    };
    let left = at(first);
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
      low[c] = Math.max(-1, min * gain);
      high[c] = Math.min(1, max * gain);
      left = right;
    }
  }
}

/** How loud the loud parts are: nearly the highest value of the pieces of 20 ms. */
function quantileOfPeaks(values: Float32Array): number {
  const piece = RATE / 50;
  const peaks = new Float32Array(Math.ceil(values.length / piece));
  values.forEach((v, i) => {
    const at = Math.floor(i / piece);
    if (Math.abs(v) > peaks[at]!) peaks[at] = Math.abs(v);
  });
  return peaks.sort()[Math.floor(0.997 * (peaks.length - 1))] ?? 0;
}
