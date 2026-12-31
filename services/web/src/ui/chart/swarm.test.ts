import { describe, expect, it } from "vitest";
import { swarm } from "./swarm";

const ROOM = { width: 400, size: 14, reach: 40 };

describe("swarm", () => {
  it("keeps every point at its value and none on top of another", () => {
    const placed = swarm(
      [300, 301, 303, 100, 300].map((x) => ({ x, name: "Car" })),
      ROOM,
    );
    expect(placed.map((p) => p.x)).toEqual([300, 301, 303, 100, 300]);
    for (const [i, a] of placed.entries())
      for (const b of placed.slice(i + 1))
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(14);
  });
  it("stays in the chart when very many have the same value", () => {
    const placed = swarm(
      Array.from({ length: 200 }, () => ({ x: 390, name: "Car" })),
      ROOM,
    );
    expect(Math.max(...placed.map((p) => Math.abs(p.y)))).toBeLessThanOrEqual(40);
  });
  it("names the first ones and leaves out names without room, inside of the chart", () => {
    const names = swarm(
      Array.from({ length: 60 }, (_, i) => ({ x: 340 + i, name: "Medium housing" })),
      ROOM,
    ).map((p) => p.name);
    expect(names[0]).not.toBeNull();
    expect(names.some((n) => n === null)).toBe(true);
    for (const name of names) if (name) expect(name.x).toBeGreaterThanOrEqual(0);
  });
});
