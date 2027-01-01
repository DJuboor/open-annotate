import { expect, test } from "vitest";
import { alikeInWords, groupsOf, noteOf, remedyInWords, sharedInWords, surprise } from "./together";

const part = (name: string, items: number, groups = 0) => ({ name, items, groups });

test("what is kept together is called by its name, or by its values", () => {
  expect(sharedInWords("folder", "image", 12)).toBe("Images in the same folder (12 folders)");
  expect(sharedInWords("metadata:video", "image", 10)).toBe("The same video (10 videos)");
  expect(sharedInWords("metadata:patient_id", "volume", 1)).toBe("The same patient id (1 value)");
  expect(["city", "day", "box", "address"].map((name) => groupsOf(2, `metadata:${name}`))).toEqual([
    "2 cities",
    "2 days",
    "2 boxes",
    "2 values",
  ]);
  const shared = { by: "metadata:video", groups: 3, items: 90, is_label: false };
  expect(noteOf(shared, 100, "image")).toBe("10 images without one count by themselves");
  expect(noteOf(shared, 90, "image")).toBeUndefined();
});

test("a part that checks nothing is said with the number, and what changes it", () => {
  const parts = [part("train", 880), part("val", 236)];
  expect(alikeInWords({ checked: 200, alike: 136, is_much: true }, parts, "image")).toBe(
    "Of 200 images looked at in val, 136 look almost the same as one in train, like frames of one " +
      "video. A score on them says more about memory than about new images.",
  );
  expect(alikeInWords({ checked: 236, alike: 200, is_much: true }, parts, "audio")).toBe(
    "Of the 236 recordings in val, 200 are of somebody who also speaks in train. A score on them " +
      "says little about the voices of other people.",
  );
  expect(remedyInWords({ by: "metadata:video", checked: 200, alike: 3 })).toBe(
    "With each video kept together, it is 3 of 200.",
  );
});

test("parts that are empty or far from their share say why", () => {
  const few = [part("train", 5, 1), part("val", 5, 1), part("test", 0)];
  const video = "metadata:video";
  expect(surprise(few, { name: "a", items: 5 }, video, "image")).toBe(
    "test would be empty: there are only 2 videos to divide.",
  );
  const uneven = [part("train", 90, 1), part("val", 10, 3)];
  expect(surprise(uneven, { name: "a", items: 90 }, video, "image")).toContain(
    "Video a has 90 of the 100 images, and stays whole.",
  );
  expect(surprise(few, null, null, "image")).toContain("chance decides");
  expect(surprise(uneven, null, null, "image")).toBeUndefined();
});
