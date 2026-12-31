import { expect, test } from "vitest";
import { Seen } from "./seen";

const screen = (x: number, y: number) => ({ x0: x, y0: y, x1: x + 2000, y1: y + 1200 });

test("what stood still on the screen counts, and comes back from what the server kept", () => {
  const seen = new Seen(40_000, 30_000);
  expect([seen.side, seen.across, seen.down]).toEqual([512, 79, 59]);
  expect(seen.look(screen(0, 0))).toBe(false); // for the first moment
  expect(seen.look(null)).toBe(false); // zoomed out
  expect(seen.look(screen(0, 0))).toBe(false);
  expect(seen.look(screen(300, 0))).toBe(true);
  // Cells whose middle was there both times: at 768, 1280 and 1792, and at 256 and 768.
  expect(seen.share).toBeCloseTo(6 / (79 * 59));
  const again = new Seen(40_000, 30_000, () => true, seen.text);
  expect(again.share).toBe(seen.share);
  expect(again.text).toBe(seen.text);
  expect(seen.text.length).toBeLessThan(4000);
  expect(new Seen(4000, 3000, () => true, seen.text).share).toBe(0); // the file is another one
});

test("one key leads through all of it in rows, without the empty corners", () => {
  // The right half of the lower half is empty.
  const seen = new Seen(9000, 7000, ({ x0, y0 }) => x0 < 4500 || y0 < 3500);
  let at = screen(0, 0);
  const visited: string[] = [];
  for (let i = 0; i < 100; i++) {
    seen.look(at);
    seen.look(at);
    const next = seen.next(at);
    if (!next) break;
    visited.push(`${next.x0} ${Math.round(next.y0)}`);
    if (next.y0 > at.y0) expect(next.x0).toBe(0);
    else expect(next.x0).toBeGreaterThan(at.x0);
    at = next;
  }
  expect(seen.share).toBe(1);
  expect(new Set(visited).size).toBe(visited.length);
  expect(visited.length).toBeLessThan(50);
});

test("pressing the key again before anything counted still goes on", () => {
  const seen = new Seen(9000, 7000);
  const first = seen.next(screen(0, 0))!;
  const second = seen.next(first)!;
  expect(second.x0).toBeGreaterThan(first.x0);
});
