import { expect, it } from "vitest";
import { consonants, shownSign, signsIn, signsLike, vowels } from "./ipa";

it("has each sign where the table of the IPA has it, and finds it by a letter that looks like it", () => {
  const nasal = consonants.find((r) => r.name === "Nasal")!;
  expect(nasal.cells.filter(Boolean).map((s) => s!.text)).toEqual([
    ...["m", "ɱ", "n", "ɳ", "ɲ", "ŋ", "ɴ"],
  ]);
  expect(vowels[0]!.cells.map((s) => s?.text)).toEqual(["i", "y", "ɨ", "ʉ", "ɯ", "u"]);
  expect(signsLike("N").slice(0, 2)).toEqual(["ŋ", "ɲ"]);
});

it("offers the signs that a project uses, the most used first, and no letters of a keyboard", () => {
  expect(signsIn(["ʃɔ̃ʃ", "no | way"], ["ŋ"]).map((s) => s.text)).toEqual(["ʃ", "ŋ", "ɔ", "\u0303"]);
  expect(shownSign("\u0303")).toBe("◌\u0303");
});
