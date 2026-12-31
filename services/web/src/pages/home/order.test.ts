import { expect, test } from "vitest";
import { byActivity, byUrgency } from "./order";

test("recent work comes first, and new projects are added below those of the same day", () => {
  const now = Date.parse("2026-12-26T15:00:00Z");
  const project = (id: string, created_at: string) => ({ id, created_at });
  const projects = [
    project("second sample", "2026-12-26T09:01:00Z"),
    project("first sample", "2026-12-26T09:00:00Z"),
    project("idle", "2026-12-20T00:00:00Z"),
    project("old, worked on yesterday", "2025-01-01T00:00:00Z"),
  ];
  const activity = [{ project_id: "old, worked on yesterday", days: [4, 0, 2, 0] }];
  expect(byActivity(projects, activity, now).map((p) => p.id)).toEqual([
    "first sample",
    "second sample",
    "old, worked on yesterday",
    "idle",
  ]);
});

test("the highest priority comes first, and then what is due first", () => {
  const work = (id: string, priority: number, due_at: string | null = null) => ({
    ...{ id, priority, due_at },
  });
  const sorted = [
    work("no date", 0),
    work("later", 0, "2026-12-31T00:00:00Z"),
    work("sooner", 0, "2026-12-30T00:00:00Z"),
    work("low", -1, "2026-12-01T00:00:00Z"),
    work("high", 10),
  ].sort(byUrgency);
  expect(sorted.map((w) => w.id)).toEqual(["high", "sooner", "later", "no date", "low"]);
});
