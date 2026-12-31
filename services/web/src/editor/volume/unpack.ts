/** Unpacks the slices of a scan, away from the page, so that it stays smooth meanwhile. */
import type { Header, Slice } from "./copy";

/** What it needs to know about a slice. */
export type Form = Pick<Header, "width" | "height" | "color">;

export async function unpacked(packed: Uint8Array<ArrayBuffer>, form: Form): Promise<Slice> {
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate"));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const { width, height, color } = form;
  const size = width * height;
  if (color) {
    const pixels = new Uint8Array(size * 3);
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let i = 0; i < size; i++) {
        if (i % width === 0) sum = 0;
        sum = (sum + raw[c * size + i]!) & 255;
        pixels[i * 3 + c] = sum;
      }
    }
    return pixels;
  }
  const numbers = new Int16Array(size);
  for (let row = 0, i = 0; row < height; row++) {
    let sum = 0;
    // An Int16Array keeps the lower 16 bits, which is the sum modulo 65,536.
    for (const end = i + width; i < end; i++) {
      sum += raw[i]! | (raw[size + i]! << 8);
      numbers[i] = sum;
    }
  }
  return numbers;
}

/** Two are enough: the network brings slices more slowly than they are unpacked. */
const WORKERS = 2;
let workers: Worker[] | null = null;
let count = 0;
const waiting = new Map<number, { done: (slice: Slice) => void; fail: (e: Error) => void }>();

function started(): Worker[] {
  workers ??= Array.from({ length: WORKERS }, () => {
    const worker = new Worker(new URL("./unpack.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<{ id: number; slice?: Slice }>) => {
      const asked = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.slice) asked?.done(data.slice);
      else asked?.fail(new Error("This slice could not be read."));
    };
    return worker;
  });
  return workers;
}

/** The same in one of the workers, where there are any. */
export function unpackedAside(packed: Uint8Array<ArrayBuffer>, form: Form): Promise<Slice> {
  if (typeof Worker === "undefined") return unpacked(packed, form);
  const id = count++;
  const { width, height, color } = form;
  return new Promise((done, fail) => {
    waiting.set(id, { done, fail });
    started()[id % WORKERS]!.postMessage({ id, packed, form: { width, height, color } });
  });
}
