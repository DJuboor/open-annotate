import { expect, test } from "vitest";
import { comparedPace } from "./pace";

test("only a clear difference over enough tasks is told", () => {
  const pace = (submitted: number, own: number | null, usual = 10_000) =>
    comparedPace({ submitted, task_ms: own, usual_task_ms: usual });
  expect(pace(20, 31_000)).toBe("3.1 × as long");
  expect(pace(200, 5_000)).toBe("0.5 × as long");
  expect(pace(200, 14_900)).toBeNull();
  expect(pace(19, 31_000)).toBeNull();
  expect(pace(0, null)).toBeNull();
});
