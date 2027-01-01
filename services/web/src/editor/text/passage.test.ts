import { describe, expect, it } from "vitest";
import { lanes, Passage, passageOf } from "./passage";

const TEXT = "Zoë 👩‍👩‍👧 met José\r\nin 🇫🇷 Paris.\r\nزار محمد القاهرة أمس 🎉 ok";
const range = (text: string, words: string) => {
  const start = text.indexOf(words);
  return { start, end: start + words.length };
};

describe("Passage", () => {
  it("goes by the words of the item, when it has them", () => {
    const text = "Zoë 👩‍👩‍👧 don't 1961-1964";
    const words = ["Zoë", "👩‍👩‍👧", "do", "n't", "1961-1964"].map((w) => {
      const at = text.indexOf(w);
      const start = [...text.slice(0, at)].length;
      return [start, start + [...w].length];
    });
    const passage = passageOf({ text, words });
    const at = (word: string, inside = 1) => {
      const found = passage.wordAt(text.indexOf(word) + inside);
      return found && passage.slice(found);
    };
    expect(at("n't")).toBe("n't");
    expect(at("don't", 0)).toBe("do");
    expect(at("1964")).toBe("1961-1964");
    const start = text.indexOf("1961") + 2;
    expect(passage.slice(passage.snap({ start, end: start + 1 })!)).toBe("1961-1964");
  });

  it("moves an end by one letter, and over the spaces between words", () => {
    const text = "من المغرب وتونس، in Zoë\u0308 New York";
    const passage = new Passage(text);
    const nudged = (words: string, side: "start" | "end", step: 1 | -1) =>
      passage.slice(passage.nudge(range(text, words), side, step));
    expect(nudged("وتونس", "start", 1)).toBe("تونس");
    expect(nudged("تونس", "start", -1)).toBe("وتونس");
    expect(nudged("Zoë\u0308", "end", -1)).toBe("Zo");
    expect(nudged("New", "end", 1)).toBe("New Y");
    expect(nudged("New Y", "end", -1)).toBe("New");
    expect(nudged("k", "end", 1)).toBe("k");
    expect(nudged("k", "start", 1)).toBe("k");
  });

  it("converts to code points and back, whatever stands before", () => {
    const passage = new Passage(TEXT);
    const points = [...TEXT];
    for (const words of ["Zoë", "José", "🇫🇷", "Paris", "محمد", "القاهرة", "🎉", "ok"]) {
      const { start, end } = range(TEXT, words);
      const { start: a, end: b } = passage.pointsOf({ start, end });
      expect(points.slice(a, b).join("")).toBe(words);
      expect(passage.unitsOf({ start: a, end: b })).toEqual({ start, end });
    }
    expect(passage.unitsOf({ start: 0, end: 9999 }).end).toBe(TEXT.length);
  });

  it("grows a selection to whole words and drops spaces", () => {
    const passage = new Passage(TEXT);
    const snapped = (start: number, end: number) => {
      const found = passage.snap({ start, end });
      return found && passage.slice(found);
    };
    const { start } = range(TEXT, "Paris");
    expect(snapped(start + 2, start + 3)).toBe("Paris");
    expect(snapped(start - 1, start + 1)).toBe("Paris");
    expect(snapped(start - 1, start)).toBeNull();
    const arabic = range(TEXT, "القاهرة");
    expect(snapped(arabic.start + 1, arabic.end - 2)).toBe("القاهرة");
    expect(snapped(4, 6)).toBe("👩‍👩‍👧");
  });

  it("walks over words and stretches a range", () => {
    const passage = new Passage("Dr. Ada, of London.");
    const said = [];
    for (let at = passage.word(0, 1); at; at = passage.word(at.end, 1))
      said.push(passage.slice(at));
    expect(said).toEqual(["Dr", "Ada", "of", "London"]);
    const ada = range(passage.text, "Ada");
    expect(passage.slice(passage.stretch(ada, "end", 1))).toBe("Ada,");
    expect(passage.slice(passage.stretch(ada, "start", -1))).toBe(". Ada");
    expect(passage.stretch(ada, "end", -1)).toEqual(ada);
  });

  it("finds the same words, but not inside of others", () => {
    const passage = new Passage("Ana met Anabel. ana, Ana; Ana's 東京 東京都");
    expect(passage.same({ start: 0, end: 3 }).map((r) => r.start)).toEqual([21, 26]);
    expect(passage.same(range(passage.text, "東京"))).toHaveLength(1);
  });

  it("finds text in any case, also with signs in it", () => {
    const passage = new Passage("İstanbul (A+B) a+b");
    expect(passage.find("a+B").map((r) => passage.slice(r))).toEqual(["A+B", "a+b"]);
  });

  it("cuts long texts into blocks that lose nothing", () => {
    for (const text of [
      "",
      "short",
      "line\n\n".repeat(900),
      "One sentence here. ".repeat(900),
      "👍🏽".repeat(4000),
      "東京".repeat(4000),
    ]) {
      const { blocks } = new Passage(text);
      expect(blocks[0]).toBe(0);
      expect(blocks.at(-1)).toBe(text.length);
      const parts = blocks.slice(1).map((end, i) => text.slice(blocks[i], end));
      expect(parts.every((p) => p.length <= 2400)).toBe(true);
      expect(parts.every((p) => !/\p{Surrogate}/u.test(p))).toBe(true);
    }
  });

  it("knows which way a paragraph runs", () => {
    const passage = new Passage(TEXT);
    expect(passage.isRtl(TEXT.indexOf("Paris"))).toBe(false);
    expect(passage.isRtl(TEXT.indexOf("ok"))).toBe(true);
  });
});

it("puts overlapping ranges into different lanes and uses free ones again", () => {
  const ranges = [
    { start: 0, end: 10 },
    { start: 0, end: 4 },
    { start: 5, end: 7 },
    { start: 6, end: 12 },
    { start: 12, end: 13 },
  ];
  expect(lanes(ranges)).toEqual([0, 1, 1, 2, 0]);
});
