import { expect, test } from "vitest";
import { NEW_WORKFLOW, paceInWords, planInWords } from "./workflow";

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
