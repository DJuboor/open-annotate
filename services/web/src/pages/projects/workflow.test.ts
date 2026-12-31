import { expect, test } from "vitest";
import { NEW_WORKFLOW, paceInWords, planInWords, wayInWords } from "./workflow";

test("a plan says how much work it is", () => {
  const flow = { ...NEW_WORKFLOW, labels_per_item: 2 };
  expect(planInWords(1204, "image", flow)).toEqual({
    sentence: "1,204 images, each labeled by 2 people, 10% of them reviewed.",
    work: "2,408 tasks to label and about 120 reviews",
  });
  expect(planInWords(1, "video", { ...NEW_WORKFLOW, review_percent: 100 })).toEqual({
    sentence: "1 video, labeled by one person, reviewed.",
    work: "1 task to label and 1 review",
  });
  expect(planInWords(40, "chat", { ...NEW_WORKFLOW, review_percent: 0 }).sentence).toBe(
    "40 chats, each labeled by one person, not reviewed.",
  );
});

test("a small project goes on slower than one a day", () => {
  expect([49.2, 1.5, 0.9, 0.3].map(paceInWords)).toEqual([
    "About 49 are finished on a day with work",
    "About 2 are finished on a day with work",
    "About one is finished on a day with work",
    "About one is finished in 3 days with work",
  ]);
});

test("the way of an item is said in one or two sentences", () => {
  const flow = { ...NEW_WORKFLOW, labels_per_item: 3, review_percent: 20 };
  expect(wayInWords(flow, "image")).toBe(
    "3 people label each image. Where they agree less than 50%, a reviewer decides, and checks 20% of the others as well. The rest is finished at once.",
  );
  expect(wayInWords({ ...flow, ask_more: 2, review_percent: 0 }, "text")).toBe(
    "3 people label each text. Where they agree less than 50%, 2 more are asked, and if that does not settle it, a reviewer decides. The rest is finished at once.",
  );
  // One person cannot disagree, whatever the setting for it says.
  expect(wayInWords({ ...flow, labels_per_item: 1, review_percent: 0 }, "chat")).toBe(
    "One person labels each chat. Then it is finished, and nobody reviews it.",
  );
  expect(wayInWords({ ...flow, review_percent: 100 }, "text")).toBe(
    "3 people label each text, and a reviewer checks all of them.",
  );
});
