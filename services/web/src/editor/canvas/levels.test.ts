import { Blob as RealBlob } from "node:buffer";
import { beforeEach, expect, test, vi } from "vitest";
import { Levels } from "./levels";

/** Numbers of squares in the file: 0 to 3 are the full size, 4 is half of it. 1 is blank. */
const TILE = 512;
const BYTES = 100;

/** A picture of 900 x 700 as media/__init__.py writes it. A square holds only its number. */
function fileOf(): Blob {
  const head = { version: 1, width: 900, height: 700, tile: TILE, levels: 2, overview: 64 };
  const text = JSON.stringify(head).padEnd(Math.ceil(JSON.stringify(head).length / 4) * 4);
  const index = [0, 1, 2, 3, 4].flatMap((n) => [n * 7, n === 1 ? 0 : BYTES]); // 112 bytes apart
  const squares = [0, 1, 2, 3, 4].map((n) => new Uint8Array(112).fill(n));
  const size = new Uint8Array(new Uint32Array([text.length]).buffer);
  const overview = new Uint8Array(64).fill(99);
  return new RealBlob([
    "OALV",
    size,
    text,
    new Uint8Array(new Uint32Array(index).buffer),
    overview,
    ...squares,
  ]) as Blob;
}

let asked: string[] = [];

beforeEach(() => {
  asked = [];
  const file = fileOf();
  vi.stubGlobal("Blob", RealBlob);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("fetch", async (_: string, { headers }: { headers: { Range: string } }) => {
    asked.push(headers.Range);
    const [from, to] = headers.Range.slice(6).split("-").map(Number);
    return new Response(await file.slice(from, to! + 1).arrayBuffer(), { status: 206 });
  });
  vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
    const name = new Uint8Array(await blob.arrayBuffer())[0];
    return { name, width: name === 99 ? 225 : TILE, height: name === 99 ? 175 : TILE, close() {} };
  });
});

/** What is drawn at a zoom, as the number of the picture and where it goes. */
function drawn(levels: Levels, view: { x: number; y: number; scale: number }) {
  const calls: number[][] = [];
  const noop = () => {};
  const ctx = {
    canvas: { width: 600, height: 400 },
    setTransform: noop,
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    drawImage: ({ name }: { name: number }, ...at: number[]) => calls.push([name, ...at]),
  };
  levels.paint(ctx as never, view, { width: 600, height: 400, ratio: 1 } as never);
  return calls;
}

test("the whole picture is there first, and what is on the screen gets sharp", async () => {
  const levels = await Levels.open("copy");
  expect([levels.width, levels.height, asked.length]).toEqual([900, 700, 1]);
  // All of it, small: nothing else is needed.
  expect(drawn(levels, { x: 0, y: 0, scale: 0.25 })).toEqual([[99, 0, 0, 225, 175]]);
  expect(levels.isSharp).toBe(true);

  // At its own size, the overview stands in, for a moment. The square without a picture is left out.
  const view = { x: 0, y: 0, scale: 1 };
  expect(drawn(levels, view)).toEqual([[99, 0, 0, 128, 128, 0, 0, 512, 512]]);
  await vi.waitFor(() => expect(drawn(levels, view)).toEqual([[0, 0, 0, 512, 512]]));
  expect(levels.isSharp).toBe(true);
  // Neighbours and the next size came as well, in one request each for what lies side by side.
  expect(asked).toHaveLength(3);
});

test("the part for a model is as sharp as it can be, and empty corners are known", async () => {
  const levels = await Levels.open("copy");
  const calls: number[][] = [];
  const Canvas = vi.fn(function (this: object, width: number, height: number) {
    const drawImage = ({ name }: { name: number }, ...at: number[]) => calls.push([name, ...at]);
    Object.assign(this, { width, height, getContext: () => ({ drawImage }) });
  });
  vi.stubGlobal("OffscreenCanvas", Canvas);
  const part = await levels.cut({ x0: 0, y0: 500, x1: 700, y1: 700 }, 1024);
  expect([part.width, part.height]).toEqual([700, 200]);
  expect(calls.sort()).toEqual([
    [0, 0, -500, 512, 512],
    [2, 0, 12, 512, 512],
    [3, 512, 12, 512, 512],
  ]);
  expect(levels.hasPicture({ x0: 600, y0: 100, x1: 700, y1: 200 })).toBe(false);
  expect(levels.hasPicture({ x0: 600, y0: 500, x1: 700, y1: 600 })).toBe(true);
});
