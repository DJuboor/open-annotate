import { expect, it } from "vitest";
import { eachOf, spreadInWords } from "./evenly";

const kinds = (...of: [name: string, items: number, taken: number][]) =>
  of.map(([name, items, taken]) => ({ name, items, taken }));

/** Given what is taken of each kind, a sentence says how many, and which kinds had too few. */
it("says how many of each kind come of it", () => {
  const even = { taken: 44, without: 0, kinds: kinds(["car", 40, 16], ["park", 16, 16]) };
  expect(spreadInWords(even, "tag")).toBe("16 of each of 2 tags");
  const short = { ...even, without: 4, kinds: [...even.kinds, ...kinds(["ship", 12, 12])] };
  expect(spreadInWords(short, "tag")).toBe(
    "16 of each of 2 tags, all 12 of ship. 4 items without a tag stay out",
  );
  const nearly = { ...even, kinds: kinds(["car", 40, 17], ["park", 40, 16], ["river", 16, 16]) };
  expect(spreadInWords(nearly, "tag")).toBe("16 or 17 of each of 3 tags");
  const uneven = { taken: 3, without: 1, kinds: kinds(["a", 9, 2], ["b", 9, 1], ["c", 9, 0]) };
  expect(spreadInWords(uneven, "metadata:site")).toBe(
    "1 or 2 of each of 2 values of site, none of 1 more. 1 item without a value of site stays out",
  );
});

/** Given groups of a map by voice, words or sound, the sentence says what is the same in each. */
it("says by what a group of a map is one", () => {
  expect(eachOf("region:voice")).toBe("the same number of each voice");
  expect(eachOf("region:sound")).toBe("the same number of each group of similar sounds");
  expect(eachOf("region")).toBe("the same number of each group of the map");
  const even = { taken: 20, without: 391, kinds: kinds(["Voice 1", 10, 10], ["Voice 2", 10, 10]) };
  expect(spreadInWords(even, "region:voice")).toBe(
    "10 of each of 2 voices. 391 items without a voice stay out",
  );
});
