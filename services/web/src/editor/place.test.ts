import { expect, it } from "vitest";
import { readPlace, samePlace, writePlace } from "./place";

it("keeps what the address says already, also what was changed a moment ago", () => {
  window.history.replaceState({ idx: 3 }, "", "/tasks/t1?page=2");
  window.history.replaceState({ idx: 3 }, "", "/tasks/t1?stage=annotate");
  writePlace("t1", "page", 4);
  expect(window.location.search).toBe("?stage=annotate&page=4");
  expect(window.history.state).toEqual({ idx: 3 });
  expect([readPlace("page"), readPlace("frame"), samePlace()]).toEqual([4, 0, "&page=4"]);
});

it("does not send the next task to a place in the one before", () => {
  window.history.replaceState(null, "", "/tasks/t2?stage=annotate&queue");
  writePlace("t1", "frame", 90);
  expect(window.location.search).toBe("?stage=annotate&queue");
});
