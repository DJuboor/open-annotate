import { expect, it } from "vitest";
import { shortened } from "./names";

it("cuts long names in the middle, where they differ least", () => {
  const ctx = { measureText: (text: string) => ({ width: text.length * 6 }) };
  const cut = (name: string) => shortened(ctx as CanvasRenderingContext2D, name, 90);
  expect(cut("Speaker FEO070")).toBe("Speaker FEO070");
  expect(cut("Vehicle DropsOff Person")).toBe("Vehicle…Person");
  expect(cut("Vehicle PicksUp Person")).not.toBe(cut("Vehicle PicksUp Object"));
});
