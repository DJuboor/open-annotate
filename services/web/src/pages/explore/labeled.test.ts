import { expect, test } from "vitest";
import { effectInWords, labeledInWords, toLabelInWords } from "./labeled";

const effect = { matched: 0, first: 0, corrected: 0, same: 0, left: 0, why: null };

test("answers that people still confirm are filled in, not labeled", () => {
  const said = (finished: boolean, left: number, job: unknown = null) =>
    labeledInWords({ first: 22, corrected: 0, left, job }, "River", "image", { finished });
  expect(said(true, 8)).toBe("Labeled 22 images as River. 8 stay as before");
  expect(said(false, 0)).toBe("Filled in River for 22 images");
  expect(said(false, 0, {})).toBe("Filling in River for 22 images");
});

test("what is corrected is told apart from first answers, before and after", () => {
  const both = { ...effect, first: 5, corrected: 25, same: 1, left: 1 };
  expect(effectInWords(both, "image")).toBe(
    "5 get their first answer, 25 are corrected, 1 has this answer already. 1 image stays as it is, because somebody works on it now or it was skipped.",
  );
  expect(toLabelInWords(both, "River", "image")).toBe("Label 30 images as River");
  expect(labeledInWords({ ...both, left: 0 }, "River", "image", { finished: true })).toBe(
    "Labeled 5 images as River, and corrected 25",
  );
  const wrong = { ...effect, corrected: 30 };
  expect(toLabelInWords(wrong, "River", "image")).toBe("Correct 30 images to River");
  expect(labeledInWords(wrong, "River", "image", { finished: true })).toBe(
    "Corrected 30 images to River",
  );
});
