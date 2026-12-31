import { describe, expect, it } from "vitest";
import { pictureIn, withExample } from "./pictures";

describe("examples in the instructions", () => {
  it("stand side by side at the end", () => {
    const [first, second] = [pictureIn("/a.webp", "Right: one box"), pictureIn("/b.webp", "")];
    const once = withExample("Mark every car.\n", first);
    expect(once).toBe("Mark every car.\n\n## Examples\n\n![Right: one box](/a.webp)");
    expect(withExample(once, second)).toBe(`${once}\n![](/b.webp)`);
    expect(withExample("", first)).toBe(`## Examples\n\n${first}`);
  });

  it("keep brackets and lines in what they show from ending it", () => {
    expect(pictureIn("/a.webp", "A car [parked]\nin the shade")).toBe(
      "![A car \\[parked\\] in the shade](/a.webp)",
    );
  });
});
