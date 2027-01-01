import { describe, expect, it } from "vitest";
import { DEEP, route } from "./route";

const word = (x: number, y: number) => ({ x, y, w: 60, h: 20 });
const numbers = (path: string) => path.match(/-?[\d.]+/g)!.map(Number);

describe("a line between two labels", () => {
  it("runs below the words when both stand on one line", () => {
    const { path, middle } = route(word(300, 40), word(0, 40), 0, DEEP.roomy);
    expect(path).not.toContain("NaN");
    expect(middle[1]).toBeGreaterThan(60);
    expect(Math.min(...numbers(path))).toBeGreaterThanOrEqual(14);
  });

  it("goes from line to line in the margin, where no words are", () => {
    const [first, second] = [0, 1].map((lane) =>
      route(word(200, 40), word(100, 160), lane, DEEP.roomy),
    );
    for (const { path } of [first!, second!]) expect(Math.min(...numbers(path))).toBeLessThan(0);
    expect(first!.path).not.toBe(second!.path);
  });
});
