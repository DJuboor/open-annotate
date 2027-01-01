import { expect, it } from "vitest";
import type { SegmentLabel } from "./segments";
import { edgesOf, gapAt, moved, placedIn, spokenAt, type Word, wordsFor } from "./words";

/** Words that take 100 ms for each letter, with 100 ms between them. */
function said(text: string, more: Record<string, Partial<Word>> = {}): Word[] {
  let at = 0;
  return text.split(" ").map((word) => {
    const start_ms = at;
    at += 100 * word.length;
    const made = { start_ms, end_ms: at, text: word, ...more[word] };
    at += 100;
    return made;
  });
}
const shown = (words: Word[] | null) => words?.map((w) => `${w.text} ${w.start_ms}-${w.end_ms}`);
const WHOLE = { start: 0, end: 2000 };

it.each([
  // What was typed in place of a word has its time, and is no longer doubtful.
  ["a red car", "a rad car", ["a 0-100", "rad 200-500", "car 600-900"]],
  // A new word lies between its neighbors, and one that is gone takes its time along.
  ["a red car", "a red old car", ["a 0-100", "red 200-500", "old 500-600", "car 600-900"]],
  ["a red car", "a car", ["a 0-100", "car 600-900"]],
  // Two in place of one share its time, and one in place of two has all of it.
  ["I cannot go", "I can not go", ["I 0-100", "can 200-500", "not 500-800", "go 900-1100"]],
  ["sixty six now", "66 now", ["66 0-900", "now 1000-1300"]],
  ["sixty six", "sixtysix", ["sixtysix 0-900"]],
  // At the end, up to the end of the segment.
  ["a red", "a red one", ["a 0-100", "red 200-500", "one 500-2000"]],
  // Something else on both ends at once.
  ["the red car", "The red cars", ["The 0-300", "red 400-700", "cars 800-1100"]],
])("keeps the times of words that stay: “%s” becomes “%s”", (before, after, expected) => {
  const words = said(before, { red: { confidence: 0.3 } });
  expect(shown(wordsFor(after, { text: before, words }, WHOLE))).toEqual(expected);
});

it("gives no time to a text that is gone, and keeps how sure a word is that stays", () => {
  const words = said("a red", { red: { confidence: 0.3 } });
  expect(wordsFor("", { text: "a red", words }, WHOLE)).toBeNull();
  expect(wordsFor("the red", { text: "a red", words }, WHOLE)![1]!.confidence).toBe(0.3);
});

it("keeps words of a text without spaces", () => {
  const words = ["猫", "が", "好き"].map((text, n) => ({
    start_ms: 100 * n,
    end_ms: 100 * n + 100,
    text,
  }));
  const now = wordsFor("犬が好き", { text: "猫が好き", words }, WHOLE);
  expect(shown(now)).toEqual(["犬 0-100", "が 100-200", "好き 200-300"]);
});

it("finds the word at a time, and its place in the text", () => {
  const words = said("a red car");
  const label = { data: { words } } as unknown as SegmentLabel;
  const placed = placedIn({ label, text: "a  red\ncar" });
  expect(placed.map(({ start, end }) => [start, end])).toEqual([
    [0, 1],
    [3, 6],
    [7, 10],
  ]);
  expect(spokenAt(placed, 300)?.word.text).toBe("red");
  expect(spokenAt(placed, 550)).toBeUndefined(); // between two words
});

it("divides words where one becomes the other, and moves an edge only up to the next", () => {
  const words = [
    { start_ms: 100, end_ms: 400, text: "red" },
    { start_ms: 400, end_ms: 700, text: "car" },
    { start_ms: 900, end_ms: 1000, text: "no" },
  ];
  expect(gapAt(words, 300)).toEqual({ count: 1, at: 400 });
  expect(gapAt(words, 800)).toEqual({ count: 2, at: 800 }); // in the pause, where it was asked for
  const edges = edgesOf(words, { start: 100, end: 1000 });
  expect(edges.map((e) => e.at)).toEqual([400, 700, 900]);
  expect(shown(moved(words, edges[0]!, 50, WHOLE))).toEqual([
    "red 100-100",
    "car 100-700",
    "no 900-1000",
  ]);
  expect(shown(moved(words, edges[1]!, 950, WHOLE))![1]).toBe("car 400-900");
});
