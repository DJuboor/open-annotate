import { expect, it } from "vitest";
import type { Frames } from "./frames";
import { type News, type Order, type Row, Run } from "./run";
import type { Box, Picture, Tracker } from "./tracker";

const COUNT = 200;
const box = (x: number): Box => [x, 20, 10, 10];
/** One picture for every frame, all gray, and white from a cut on. */
const picturesWith = (cut: number): { frames: Frames; asked: number[] } => {
  const asked: number[] = [];
  const frames: Frames = async function* (from, to, every) {
    const way = to < from ? -every : every;
    for (let frame = from; (to - frame) * way >= 0; frame += way) {
      asked.push(frame);
      const data = new Uint8Array(40 * 40 * 4).fill(frame >= cut ? 255 : 100);
      yield { frame, picture: { data, width: 40, height: 40, frame } as Picture };
    }
  };
  return { frames, asked };
};

/** Follows with somebody who knows in which frames each object can be seen. */
async function follow(orders: Order[], isSeen: (job: number, frame: number) => boolean, cut = 999) {
  const steps: number[][] = [];
  const tracker = {
    start: async () => {},
    stop: () => {},
    step: async (picture: Picture, ids: number[]) => {
      if (ids.length) steps.push([...ids]);
      const { frame } = picture as Picture & { frame: number };
      return new Map(
        ids.map((id) => [id, { box: isSeen(id, frame) ? box(10) : null, sure: 1 }] as const),
      );
    },
  };
  const { frames, asked } = picturesWith(cut);
  const found = new Map<number, { rows: Row[]; done: News["done"] }>();
  const video = { fps: 10, count: COUNT, width: 40, height: 40 };
  await new Promise<void>((over, fail) => {
    const tell = (news: News[]) => {
      for (const { job, rows, done } of news) {
        const all = found.get(job) ?? { rows: [], done: null };
        all.rows.push(...rows);
        found.set(job, { ...all, done });
      }
      if (found.size === orders.length && [...found.values()].every((f) => f.done)) over();
    };
    new Run(tracker as unknown as Tracker, frames, video, 1, tell, fail).add(orders);
  });
  return { found, steps, asked };
}

const order = (job: number, from: number, to: number): Order => ({
  job,
  drawn: { frame: from, box: box(10) },
  from: { frame: from, box: box(10), isHidden: false },
  to,
});

it("follows several objects together, and those that began earlier catch up", async () => {
  const orders = [order(1, 50, 199), order(2, 0, 199), order(3, 50, 80), order(4, 60, 20)];
  const { found, steps, asked } = await follow(orders, () => true);
  expect([...found.values()].map((f) => f.done)).toEqual(["end", "end", "end", "end"]);
  expect(found.get(2)!.rows.map((r) => r.frame)).toEqual(
    Array.from({ length: 199 }, (_, i) => i + 1),
  );
  expect(found.get(3)!.rows.at(-1)!.frame).toBe(80);
  expect(
    found
      .get(4)!
      .rows.map((r) => r.frame)
      .slice(0, 2),
  ).toEqual([59, 58]);
  // Once they are at the same frame, the video is decoded once for both.
  expect(steps.filter((ids) => ids.includes(1) && ids.includes(2)).length).toBeGreaterThan(120);
  expect(asked.filter((frame) => frame === 150)).toHaveLength(1);
});

it("gives an object up after a cut, or when it does not come back", async () => {
  const cut = await follow([order(1, 10, 199)], () => true, 90);
  expect(cut.found.get(1)).toMatchObject({ done: "gone" });
  expect(cut.found.get(1)!.rows.at(-1)).toMatchObject({ frame: 89, box: box(10) });
  // It was at the edge of the picture, so it is enough that it is away for a second.
  const gone = await follow([order(1, 10, 199)], (_, frame) => frame < 50);
  expect(gone.found.get(1)!.done).toBe("end");
});
