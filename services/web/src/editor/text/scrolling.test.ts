import { expect, it } from "vitest";
import { missing } from "./scrolling";

/** Given words of 40 pixels in a view of 600, it scrolls by what is hidden of them, and no more. */
it("leaves words that can be seen where they are", () => {
  const to = (top: number) => missing(top, top + 40, 600);
  expect([to(0), to(300), to(560)]).toEqual([0, 0, 0]);
  expect([to(-25), to(580), to(900)]).toEqual([-25, 20, 340]);
});
