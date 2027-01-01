/**
 * The copy of a medical image that browsers load: its header, and slices that come one by one.
 *
 *     const volume = await Volume.open(item.url);       // the header and the slice to start with
 *     const slice = await volume.slice(volume.header.start);
 *     paint(slice, volume.header, volume.header.windows[0], pixels);
 *     const stop = volume.loadAll(() => redraw());      // the others, from there outward
 *
 * media/__init__.py on the server describes the layout.
 */

import { unpackedAside } from "./unpack";

/** Which values are shown: from center - width / 2, which is black, to center + width / 2. */
export interface Window {
  name: string;
  center: number;
  width: number;
}

export interface Header {
  kind: string;
  width: number;
  height: number;
  slices: number;
  color: boolean;
  /** The slice that says most. */
  start: number;
  /** Millimeters between columns, rows and slices. A single picture has two numbers. */
  spacing: number[] | null;
  /** Three rows of the matrix from (column, row, slice) to the patient. */
  matrix: number[] | null;
  positions?: number[];
  /** Which side of the patient is where on the screen, and at the first and the last slice. */
  letters: Record<"left" | "right" | "top" | "bottom" | "first" | "last", string> | null;
  at_detector?: boolean;
  /** Only in loops over time. */
  fps?: number;
  slope: number;
  intercept: number;
  unit: string | null;
  /** In a PET: what a value is multiplied with for the SUV by body weight. */
  suv?: number | null;
  lowest: number;
  highest: number;
  inverted: boolean;
  windows: Window[];
  at: [start: number, bytes: number][];
}

/** Stored numbers, row after row, where value = n * slope + intercept; or red, green and blue. */
export type Slice = Int16Array | Uint8Array;

/** Enough for the header and the first slice of nearly every scan. */
const FIRST = 400_000;
/** How many bytes of unpacked slices are kept: 80 with 512 x 512 pixels. */
const KEPT = 40_000_000;

async function bytesOf(url: string, from: number, to?: number, signal?: AbortSignal) {
  const answer = await fetch(url, { headers: { Range: `bytes=${from}-${to ?? ""}` }, signal });
  if (!answer.ok) throw new Error("This scan could not be loaded.");
  return answer;
}

export class Volume {
  private packed = new Map<number, Uint8Array<ArrayBuffer>>();
  private ready = new Map<number, Slice>();
  private waiting = new Map<number, Promise<Slice>>();

  private constructor(
    private url: string,
    readonly header: Header,
    /** Where the slices begin in the file. */
    private base: number,
    private room: number,
  ) {}

  /** @param room How many bytes of unpacked slices it keeps. */
  static async open(url: string, signal?: AbortSignal, room = KEPT): Promise<Volume> {
    const answer = await bytesOf(url, 0, FIRST - 1, signal);
    const start = new Uint8Array(await answer.arrayBuffer());
    const view = new DataView(start.buffer);
    if (start.length < 8 || view.getUint32(0) !== 0x4f41564c) {
      throw new Error("This is not the copy of a scan.");
    }
    const base = 8 + view.getUint32(4, true);
    const text = base <= start.length ? start.subarray(8, base) : null;
    const whole =
      text ?? new Uint8Array(await (await bytesOf(url, 8, base - 1, signal)).arrayBuffer());
    const volume = new Volume(url, JSON.parse(new TextDecoder().decode(whole)), base, room);
    volume.keep(start, 0);
    return volume;
  }

  /** Remembers the slices that are whole in a part of the file. */
  private keep(part: Uint8Array<ArrayBuffer>, from: number): number[] {
    const kept: number[] = [];
    this.header.at.forEach(([at, bytes], n) => {
      const start = this.base + at - from;
      if (start < 0 || start + bytes > part.length || this.packed.has(n)) return;
      this.packed.set(n, part.slice(start, start + bytes));
      kept.push(n);
    });
    return kept;
  }

  /** Whether a slice can be shown without asking the server. */
  has(n: number): boolean {
    return this.packed.has(n);
  }

  /** How many slices are here. */
  get loaded(): number {
    return this.packed.size;
  }

  /** A slice that was unpacked lately, for drawing without waiting. */
  now(n: number): Slice | undefined {
    return this.ready.get(n);
  }

  slice(n: number): Promise<Slice> {
    const known = this.ready.get(n);
    if (known) return Promise.resolve(known);
    const before = this.waiting.get(n);
    if (before) return before;
    const loading = this.load(n).finally(() => this.waiting.delete(n));
    this.waiting.set(n, loading);
    return loading;
  }

  private async load(n: number): Promise<Slice> {
    if (!this.packed.has(n)) {
      const [at, bytes] = this.header.at[n]!;
      const from = this.base + at;
      const answer = await bytesOf(this.url, from, from + bytes - 1);
      this.packed.set(n, new Uint8Array(await answer.arrayBuffer()));
    }
    const slice = await unpackedAside(this.packed.get(n)!, this.header);
    this.ready.set(n, slice);
    for (const old of this.ready.keys()) {
      if (this.ready.size <= 3 || this.ready.size * slice.byteLength <= this.room) break;
      this.ready.delete(old);
    }
    return slice;
  }

  /**
   * Loads what is missing in one request, which brings the slices from the start outward. Returns
   * what stops it.
   */
  loadAll(onSlices: (slices: number[]) => void): () => void {
    const stop = new AbortController();
    const missing = this.header.at.filter((_, n) => !this.packed.has(n)).map(([at]) => at);
    const run = async () => {
      if (!missing.length) return;
      let from = this.base + Math.min(...missing);
      const answer = await bytesOf(this.url, from, undefined, stop.signal);
      const reader = answer.body!.getReader();
      let parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (value) {
          parts.push(value);
          size += value.length;
        }
        if (size > 1_000_000 || (done && size)) {
          const part = new Uint8Array(size);
          let at = 0;
          for (const p of parts) {
            part.set(p, at);
            at += p.length;
          }
          const kept = this.keep(part, from);
          // What belongs to a slice that is not whole yet waits for the rest of it.
          const used = Math.max(
            0,
            ...kept.map((n) => this.base + this.header.at[n]![0] + this.header.at[n]![1] - from),
          );
          parts = [part.subarray(used)];
          size -= used;
          from += used;
          if (kept.length) onSlices(kept);
        }
        if (done) return;
      }
    };
    run().catch(() => {}); // single slices are asked for again when somebody looks at them
    return () => stop.abort();
  }
}

/** Writes a slice as RGBA pixels, in the window that somebody chose. */
export function paint(
  slice: Slice,
  { color, slope, intercept, inverted }: Header,
  { center, width }: Pick<Window, "center" | "width">,
  pixels: Uint8ClampedArray,
): void {
  const out = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
  if (color) {
    for (let i = 0, at = 0; i < out.length; i++, at += 3) {
      out[i] = 0xff000000 | (slice[at + 2]! << 16) | (slice[at + 1]! << 8) | slice[at]!;
    }
    return;
  }
  const low = center - width / 2;
  const scale = 255 / (width || 1);
  for (let i = 0; i < out.length; i++) {
    let gray = (slice[i]! * slope + intercept - low) * scale;
    gray = gray < 0 ? 0 : gray > 255 ? 255 : gray;
    if (inverted) gray = 255 - gray;
    out[i] = 0xff000000 | ((gray | 0) * 0x010101);
  }
}
