/** Turns pieces of sound into columns of a spectrogram. */
export interface Job {
  id: number;
  /** Pieces of SIZE samples, each a column or, with several per column, the loudest counts. */
  pieces: Float32Array<ArrayBuffer>;
  perColumn: number;
  rows: number;
  rate: number;
  /** The loudest amplitude of the recording, which becomes the darkest. */
  loudest: number;
}
export interface Done {
  id: number;
  /** 0 to 255, row by row from the top, which is the highest frequency. */
  levels: Uint8Array<ArrayBuffer>;
}

export const SIZE = 1024;
const RANGE = 62; // decibels between the darkest and nothing

const hann = Float32Array.from(
  { length: SIZE },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE),
);
const cos = Float32Array.from({ length: SIZE / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / SIZE));
const sin = Float32Array.from({ length: SIZE / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / SIZE));
const reversed = Uint16Array.from({ length: SIZE }, (_, i) => {
  let r = 0;
  for (let bit = 1; bit < SIZE; bit <<= 1) r = (r << 1) | (i & bit ? 1 : 0);
  return r;
});

function transform(re: Float32Array, im: Float32Array): void {
  for (let half = 1; half < SIZE; half <<= 1) {
    const step = SIZE / (2 * half);
    for (let start = 0; start < SIZE; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const c = cos[k * step]!;
        const s = sin[k * step]!;
        const r = re[b]! * c + im[b]! * s;
        const i = im[b]! * c - re[b]! * s;
        re[b] = re[a]! - r;
        im[b] = im[a]! - i;
        re[a]! += r;
        im[a]! += i;
      }
    }
  }
}

/** The frequency at a height, from 0 at the bottom to 1. Low ones get more room, as we hear. */
export function frequencyAt(height: number, highest: number): number {
  const mel = (f: number) => Math.log1p(f / 700);
  return 700 * Math.expm1(height * mel(highest));
}
export function heightOf(frequency: number, highest: number): number {
  return Math.log1p(frequency / 700) / Math.log1p(highest / 700);
}

export function spectrum({ pieces, perColumn, rows, rate, loudest }: Job): Uint8Array<ArrayBuffer> {
  const columns = pieces.length / SIZE / perColumn;
  const levels = new Uint8Array(rows * columns);
  const re = new Float32Array(SIZE);
  const im = new Float32Array(SIZE);
  const power = new Float32Array(SIZE / 2 + 1);
  const bins = Array.from({ length: rows + 1 }, (_, row) =>
    Math.min(SIZE / 2 - 1, (frequencyAt(1 - row / rows, rate / 2) / rate) * SIZE),
  );
  // A tone of this amplitude has this power in its bin. Speech spreads over many, so the
  // darkest is a little lower.
  const darkest = 20 * Math.log10((loudest * SIZE) / 4) - 8;
  for (let column = 0; column < columns; column++) {
    power.fill(0);
    for (let p = 0; p < perColumn; p++) {
      const at = (column * perColumn + p) * SIZE;
      for (let i = 0; i < SIZE; i++) {
        re[reversed[i]!] = pieces[at + i]! * hann[i]!;
        im[i] = 0;
      }
      transform(re, im);
      for (let k = 0; k <= SIZE / 2; k++) {
        const value = re[k]! ** 2 + im[k]! ** 2;
        if (value > power[k]!) power[k] = value;
      }
    }
    for (let row = 0; row < rows; row++) {
      const high = bins[row]!;
      const low = bins[row + 1]!;
      let value = 0;
      if (high - low < 1) {
        const k = Math.floor((high + low) / 2);
        const share = (high + low) / 2 - k;
        value = power[k]! * (1 - share) + power[k + 1]! * share;
      } else for (let k = Math.floor(low); k <= high; k++) value = Math.max(value, power[k]!);
      const level = 1 + (10 * Math.log10(value + 1e-12) - darkest) / RANGE;
      levels[row * columns + column] = Math.max(0, Math.min(1, level)) * 255;
    }
  }
  return levels;
}

if (typeof window === "undefined") {
  self.onmessage = ({ data }: MessageEvent<Job>) => {
    const levels = spectrum(data);
    self.postMessage({ id: data.id, levels } satisfies Done, { transfer: [levels.buffer] });
  };
}
