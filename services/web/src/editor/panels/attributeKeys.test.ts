import { describe, expect, it } from "vitest";
import type { Attribute } from "../types";
import { FEW, keysFor } from "./attributeKeys";

const options = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `o${i}`, name: `Option ${i}` }));

describe("keysFor", () => {
  it("counts through flags and options, and gives a long list one key", () => {
    const attributes = [
      { id: "occluded", name: "Occluded", type: "boolean" },
      { id: "pose", name: "Pose", type: "select", options: options(2) },
      { id: "make", name: "Make", type: "select", options: options(FEW + 1) },
      { id: "seen", name: "Seen", type: "multiselect", options: options(7) },
    ] as Attribute[];
    const keys = keysFor(attributes);
    expect(keys.get("occluded")).toBe("1");
    expect(keys.get("pose/o0")).toBe("2");
    expect(keys.get("pose/o1")).toBe("3");
    expect(keys.get("make")).toBe("4");
    expect(keys.get("seen/o5")).toBe("0");
    expect(keys.get("seen/o6")).toBe("shift+1");
  });
});
