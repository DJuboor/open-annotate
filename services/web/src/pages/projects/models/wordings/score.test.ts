import { expect, it } from "vitest";
import {
  type Box,
  compare,
  each,
  type Find,
  type Marked,
  propose,
  range,
  sum,
  sureEnough,
  work,
} from "./score";
import { boxOf, FOR_NAMES } from "./spans";

const find = (confidence: number, ...box: Box): Find => ({ confidence, box });
const marked = (is_crowd: boolean, ...box: Box): Marked => ({ class_id: "car", is_crowd, box });

it("counts what is found, wrong and left to do", () => {
  const labels = [
    marked(false, 0, 0, 10, 10),
    marked(false, 20, 0, 10, 10),
    marked(false, 40, 0, 10, 10),
    marked(true, 100, 0, 50, 50),
  ];
  const finds = [
    find(0.9, 0, 0, 10, 10), // as somebody drew it
    find(0.8, 0, 0, 10, 9), // the same again, which was found already
    find(0.7, 20, 0, 10, 6), // has to be corrected
    find(0.6, 60, 0, 10, 10), // nothing is there
    find(0.5, 110, 5, 10, 10), // in the crowd
  ];
  const count = compare(finds, labels, false);
  expect(count).toMatchObject({ labels: 3, found: 2, close: 1, wrong: 2 });
  expect(count.missed).toEqual([[40, 0, 10, 10]]);
  // One to draw, one to correct and two to remove, of three.
  expect(work(count)).toBeCloseTo(((1 + 0.5 + 0.4) / 3) * 100);
  expect(compare(finds, labels, true).wrong).toBe(0);
  expect(work(compare([], [], false))).toBeNull();
});

it("keeps the surest of two finds of one thing", () => {
  const finds = [find(0.5, 0, 0, 10, 10), find(0.8, 1, 0, 10, 10), find(0.4, 30, 0, 10, 10)];
  expect(each(finds).map((f) => f.confidence)).toEqual([0.8, 0.4]);
});

it("keeps what comes without a score at every limit", () => {
  const found = [find(0.5, 0, 0, 9, 9), { box: [0, 0, 9, 9] as Box, confidence: null }];
  expect(sureEnough(found, 0.9).map((f) => f.confidence)).toEqual([null]);
});

it("proposes the limit with the least work left, and the usual one when others are no better", () => {
  const isUnsure = false;
  const labels = Array.from({ length: 5 }, (_, n) => marked(false, n * 20, 0, 10, 10));
  const right = labels.map((l) => find(0.62, ...l.box));
  const wrong = [find(0.47, 200, 0, 10, 10), find(0.52, 220, 0, 10, 10)];
  expect(propose([{ finds: [...right, ...wrong], marked: labels, isUnsure }])).toBe(0.55);
  expect(propose([{ finds: right, marked: labels, isUnsure }])).toBe(0.3);
  expect(propose([{ finds: right, marked: labels.slice(1), isUnsure }])).toBeNull();
});

it("says how far the number could be off", () => {
  const good = { labels: 4, found: 4, close: 4, wrong: 0 };
  const bad = { labels: 4, found: 0, close: 0, wrong: 0 };
  expect(range([good, good, good])).toEqual([0, 0]);
  const [low, high] = range([good, bad, good, bad, good, bad])!;
  expect(work(sum([good, bad]))).toBe(50);
  expect(low).toBeLessThan(30);
  expect(high).toBeGreaterThan(70);
});

it("counts names in texts by their words, each message for itself", () => {
  const name = (confidence: number, start: number, end: number, target?: string) => ({
    confidence,
    box: boxOf({ start, end, target }),
  });
  const labels = [name(1, 0, 10), name(1, 20, 30), name(1, 0, 10, "messages/1")].map((n) => ({
    ...{ class_id: "person", is_crowd: false, box: n.box },
  }));
  const finds = [name(0.9, 0, 10), name(0.8, 20, 28), name(0.7, 0, 10, "messages/0")];
  const count = compare(finds, labels, false, FOR_NAMES);
  // One is right, one has a word too few, and one is in another message.
  expect(count).toMatchObject({ labels: 3, found: 2, close: 1, wrong: 1, astray: [finds[2]] });
  expect(count.missed).toEqual([labels[2]!.box]);
  // Under two wordings, what shares a word is one name.
  expect(each([name(0.9, 0, 10), name(0.8, 8, 16), name(0.7, 16, 20)], FOR_NAMES)).toHaveLength(2);
});
