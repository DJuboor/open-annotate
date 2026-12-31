import { Blob as RealBlob } from "node:buffer";
import { beforeEach, expect, test, vi } from "vitest";
import { type Header, paint, Volume } from "./copy";

const packed = async (bytes: Uint8Array<ArrayBuffer>) => {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

/** A slice as media/__init__.py writes it: differences to the left, low bytes, then high bytes. */
const written = (numbers: number[], width: number) => {
  const steps = numbers.map((n, i) => (i % width ? n - numbers[i - 1]! : n) & 0xffff);
  return packed(new Uint8Array([...steps.map((n) => n & 255), ...steps.map((n) => n >> 8)]));
};

async function copyOf(slices: number[][], width: number, start: number) {
  const order = slices
    .map((_, n) => n)
    .sort((a, b) => Math.abs(a - start) - Math.abs(b - start) || a - b);
  const at: [number, number][] = [];
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  for (const n of order) {
    const part = await written(slices[n]!, width);
    at[n] = [bytes, part.length];
    bytes += part.length;
    parts.push(part);
  }
  const height = slices[0]!.length / width;
  const header = { width, height, slices: slices.length, start, color: false, at };
  const text = new TextEncoder().encode(JSON.stringify(header));
  const size = new Uint8Array(new Uint32Array([text.length]).buffer);
  return new Blob(["OAVL", size, text, ...parts]);
}

beforeEach(() => vi.stubGlobal("Blob", RealBlob)); // the one of jsdom has no streams

test("slices have the values that were written, whether they come in one stream or alone", async () => {
  const slices = Array.from({ length: 40 }, (_, z) =>
    Array.from({ length: 12 }, (_, i) => (i * 7919 + z * 31) % 60_000).map((n) => n - 30_000),
  );
  const file = await copyOf(slices, 4, 20);
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (_: string, { headers }: { headers: { Range: string } }) => {
    asked.push(headers.Range);
    const [from, to] = headers.Range.slice(6).split("-");
    // The first answer is cut short, so that the slices far from the start are still missing.
    const end = asked.length === 1 ? 1200 : to ? Number(to) + 1 : file.size;
    return new Response(file.slice(Number(from), end), { status: 206 });
  });

  const volume = await Volume.open("scan");
  expect(volume.has(20)).toBe(true);
  expect(volume.has(0)).toBe(false);
  expect([...(await volume.slice(20))]).toEqual(slices[20]);
  expect(asked).toHaveLength(1);

  expect([...(await volume.slice(0))]).toEqual(slices[0]);
  expect(asked).toHaveLength(2);

  volume.loadAll(() => {});
  await vi.waitFor(() => expect(volume.loaded).toBe(40));
  expect([...(await volume.slice(39))]).toEqual(slices[39]);
  expect(asked).toHaveLength(3);
});

test("a window shows its lower end black and its upper end white, or the other way around", () => {
  const header = { color: false, slope: 2, intercept: -1000, inverted: false } as Header;
  const pixels = new Uint8ClampedArray(16);
  const grays = () => [0, 4, 8, 12].map((i) => pixels[i]);
  const slice = new Int16Array([0, 400, 500, 900]); // -1000, -200, 0 and 800
  paint(slice, header, { center: 0, width: 400 }, pixels);
  expect(grays()).toEqual([0, 0, 127, 255]);
  paint(slice, { ...header, inverted: true }, { center: 0, width: 400 }, pixels);
  expect(grays()).toEqual([255, 255, 127, 0]);
  expect(pixels[3]).toBe(255);
});
