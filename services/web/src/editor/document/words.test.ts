import { describe, expect, it } from "vitest";
import { asValue, inLines, readWords, search, textOf, type Word } from "./words";

const OPS = Object.fromEntries(
  [
    "save restore transform beginGroup endGroup paintFormXObjectBegin paintFormXObjectEnd",
    "beginAnnotation endAnnotation beginText setTextMatrix setCharSpacing setWordSpacing setHScale",
    "setLeading setTextRise setFont setGState moveText setLeadingMoveText nextLine showText",
  ]
    .flatMap((l) => l.split(" "))
    .map((name, i) => [name, i + 1]),
);
const FONT = { ascent: 0.8, descent: -0.2 };
/** Every glyph is 600 wide, as in Courier. */
const glyphs = (text: string) =>
  [...text].map((unicode) => ({ unicode, width: 600, isSpace: unicode === " " }));

function read(...commands: [string, ...unknown[]][]): Word[] {
  const list = {
    fnArray: commands.map(([name]) => OPS[name]!),
    argsArray: commands.map(([, ...args]) => args),
  };
  // A page of 200 by 100 points, of which PDF counts y from below.
  return readWords(list, OPS, () => FONT, [1, 0, 0, -1, 0, 100], [200, 100]);
}
const at = (x: number, y: number) => ["setTextMatrix", [1, 0, 0, 1, x, y]] as [string, unknown];
const font = ["setFont", "f", 10] as [string, ...unknown[]];
const show = (text: string) => ["showText", glyphs(text)] as [string, unknown];

describe("readWords", () => {
  it("finds where each word of a line is", () => {
    const [a, b] = read(["beginText"], font, at(10, 50), show("ab cde"));
    expect(a).toMatchObject({ text: "ab", box: { x0: 10, y0: 42, x1: 22, y1: 52 } });
    expect(b).toMatchObject({ text: "cde", box: { x0: 28, x1: 46 } });
  });

  it("follows spacing, stretching, kerning and new lines", () => {
    expect(
      read(["beginText"], font, ["setCharSpacing", 4], at(10, 50), show("ab"))[0]!.box.x1,
    ).toBe(26);
    expect(read(["beginText"], font, ["setHScale", 50], at(10, 50), show("ab"))[0]!.box.x1).toBe(
      16,
    );
    const kerned = [...glyphs("a"), -20, ...glyphs("b"), -600, ...glyphs("c")];
    expect(read(["beginText"], font, at(10, 50), ["showText", kerned]).map((w) => w.text)).toEqual([
      "ab",
      "c",
    ]);
    const lines = read(
      ["beginText"],
      font,
      ["moveText", 10, 80],
      show("one"),
      ["setLeadingMoveText", 5, -12],
      show("two"),
      ["nextLine"],
      show("six"),
    );
    expect(lines.map((w) => [w.box.x0, w.box.y0])).toEqual([
      [10, 12],
      [15, 24],
      [15, 36],
    ]);
  });

  it("keeps columns of a table apart that one command reaches with very wide spaces", () => {
    const words = read(["beginText"], font, ["setCharSpacing", 60], at(10, 50), show("57"));
    expect(words.map((w) => [w.text, w.box.x0, w.box.x1])).toEqual([
      ["5", 10, 16],
      ["7", 76, 82],
    ]);
  });

  it("applies the matrices of forms and filled fields, and forgets them after", () => {
    const words = read(
      font,
      ["paintFormXObjectBegin", [2, 0, 0, 2, 10, 10], null],
      ["beginText"],
      at(5, 5),
      show("in"),
      ["paintFormXObjectEnd"],
      ["beginText"],
      at(5, 5),
      show("out"),
    );
    expect(words.map((w) => [w.box.x0, w.box.x1])).toEqual([
      [20, 44],
      [5, 23],
    ]);
  });

  it("reads bold text that is drawn twice only once", () => {
    const words = read(["beginText"], font, at(10, 50), show("bold"), at(10.4, 50), show("bold"));
    expect(words).toHaveLength(1);
  });

  it("takes Chinese characters one by one, and joins them without spaces", () => {
    const words = read(["beginText"], font, at(10, 50), show("北京 上"));
    expect(words.map((w) => w.text)).toEqual(["北", "京", "上"]);
    expect(textOf(words)).toBe("北京 上");
  });
});

describe("textOf", () => {
  it("reads line by line, whatever the order in the file", () => {
    const words = read(
      ["beginText"],
      font,
      at(10, 20),
      show("three"),
      at(60, 51),
      show("two"),
      at(10, 50),
      show("one"),
    );
    expect(textOf(words)).toBe("one two\nthree");
    expect(inLines(words, (w) => w.box)).toHaveLength(2);
  });

  it("reads text that runs up the page", () => {
    const up = ["setTextMatrix", [0, 1, -1, 0, 50, 10]] as [string, unknown];
    expect(textOf(read(["beginText"], font, up, show("up the page")))).toBe("up the page");
  });
});

describe("search", () => {
  it("finds words over spaces and lines, and parts of words", () => {
    const words = read(["beginText"], font, at(10, 50), show("Total due"), at(10, 30), show("now"));
    expect(search(words, "total  DUE now")).toEqual([words]);
    expect(search(words, "ot").map((w) => w.map((x) => x.text))).toEqual([["Total"]]);
    expect(search(words, "o")).toHaveLength(2);
    expect(search(words, " ")).toEqual([]);
  });
});

/** Given words that end a part of a sentence, the value loses its mark. A short form keeps it. */
it("takes the mark at the end of words off a value", () => {
  const all = [
    "Hartmann GmbH,",
    "Total:",
    "90 days.",
    "Acme Inc.",
    "Main St.",
    "1,784.85",
    "Corp.",
  ];
  const values = [
    "Hartmann GmbH",
    "Total",
    "90 days",
    "Acme Inc.",
    "Main St.",
    "1,784.85",
    "Corp.",
  ];
  expect(all.map(asValue)).toEqual(values);
});
