import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readMovie } from "./mp4";

const FILE = new Uint8Array(readFileSync("src/editor/video/follow/mp4.fixture.mp4"));

/** Reads from memory what a server would send, and keeps how much that was. */
const reading = (file: Uint8Array<ArrayBuffer>) => {
  const asked: number[] = [];
  const read = async (from: number, to: number) => {
    asked.push(to - from);
    return file.slice(from, to);
  };
  return { read, asked };
};

it("finds the pictures of an H.264 file, in the order in which they are decoded", async () => {
  // 20 frames with 29.97 a second, a key frame every 10, and two between others that need both.
  const { read, asked } = reading(FILE);
  const { config, samples } = (await readMovie(read))!;
  expect(config).toMatchObject({ codec: expect.stringMatching(/^avc1\./), codedWidth: 64 });
  expect(samples).toHaveLength(20);
  expect(samples.flatMap((s, i) => (s.isKey ? [i] : []))).toEqual([0, 10]);
  const frames = samples.map((s) => Math.round((s.time / 1e6) * (30000 / 1001)));
  expect(frames.slice(0, 7)).toEqual([0, 3, 1, 2, 6, 4, 5]);
  expect(samples[1]).toMatchObject({ offset: 2041, size: 29 });
  expect(Math.max(...asked)).toBeLessThan(1100); // the index, and none of the pictures
});

it("leaves other files to the browser", async () => {
  expect(await readMovie(reading(new Uint8Array(5000)).read)).toBeNull();
  const cut = FILE.slice(0, 900);
  expect(await readMovie(reading(cut).read).catch(() => null)).toBeNull();
});
