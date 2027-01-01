import { expect, it } from "vitest";
import { placesIn } from "./Rendered";

/** The pieces of text on the page, when all of them stand in the source where they say. */
const words = (source: string) =>
  placesIn(source).map(({ from, to, text }) => {
    expect(source.slice(from, to)).toBe(text);
    return text;
  });

it("finds the words of formatted text in the Markdown", () => {
  expect(
    words("# Title\n\nSome **bold** and *slanted* `code` [a link](https://x.org/bold)"),
  ).toEqual(["Title", "Some ", "bold", " and ", "slanted", " ", "code", " ", "a link"]);
  expect(words("- one\n- two\n  more\n    - three\n\n1. one\n2. one")).toEqual([
    "one",
    "two\n",
    "more",
    "three",
    "one",
    "one",
  ]);
  expect(words("> quoted\n> twice\n\n| a | b |\n|---|---|\n| b | a |")).toEqual([
    "quoted\n",
    "twice",
    "a",
    "b",
    "b",
    "a",
  ]);
});

it("finds code after the line that names its language, also when it is indented", () => {
  expect(words("```js\njs\nlet js = 1;\n```")).toEqual(["js\nlet js = 1;\n"]);
  expect(words("- do\n\n  ```\n  a\n    b\n  ```").join("")).toBe("doa\n  b\n");
  expect(words("    indented\n    code").join("")).toBe("indented\ncode");
  expect(words("see `` ` `` and `b`").slice(1)).toEqual(["`", " and ", "b"]);
  expect(placesIn("`a\nb`")).toMatchObject([{ text: "a b", from: 1, to: 4 }]);
});

it("knows signs that are written in another way, and formulas", () => {
  const source = "a \\* b &amp; c &#169; \\& d";
  expect(placesIn(source).map((p) => [source.slice(p.from, p.to), p.text])).toEqual([
    ["a ", "a "],
    ["* b ", "* b "],
    ["&amp;", "&"],
    [" c ", " c "],
    ["&#169;", "©"],
    [" ", " "],
    ["& d", "& d"],
  ]);
  const pieces = placesIn("so $a_1$ and \\(b\\) hold");
  expect(pieces.filter((p) => p.isFormula).map((p) => p.text)).toEqual(["$a_1$", "\\(b\\)"]);
  expect(words("so $a_1$ and \\(b\\) hold").join("")).toBe("so $a_1$ and \\(b\\) hold");
});

it("leaves out what Markdown adds, and keeps the words of blocks apart", () => {
  const source = "[x] a@b.co &lt;b&gt;[^n]\n- [ ] one\n- two\n\n[^n]: Note";
  const text = placesIn(source).reduce((t, p) => t.padEnd(p.at, "\n") + p.text, "");
  expect(text).toBe("[x] a@b.co <b>\none\ntwo\nNote");
});

it("counts on through formulas, emoji and the same word again", () => {
  const source = "$$\nx\n$$\nthe 🎉 the **the**\n\n$y$ the";
  const places = placesIn(source);
  const the = [...source.matchAll(/the/g)].map((m) => m.index);
  const starts = places.flatMap((p) => [...p.text.matchAll(/the/g)].map((m) => p.from + m.index));
  expect(starts).toEqual(the);
});
