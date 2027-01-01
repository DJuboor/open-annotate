import { afterEach, expect, test, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { describe, type Files, optionsOf, USUAL } from "./Form";
import type { Format } from "./formats";

vi.mock("@/shell/me", () => ({}));

afterEach(() => void vi.useRealTimers());

const files = (bytes: number, isHere = true): Files => ({
  items: 907,
  checked: 907,
  empty: 0,
  media_bytes: bytes,
  media_is_here: isHere,
});
const has = (id: string, about: Files | null, media: boolean | null = null) =>
  optionsOf({ ...USUAL, media }, { id } as Format, about).include_media;

test("days and classes are sent as moments and ids, and told in the list of exports", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 30, 12) }); // days of another year are told with it
  const wanted = { ...USUAL, days: "2026-12-01..2026-12-27", classes: ["car", "bus"] };
  const options = optionsOf(wanted, { id: "coco" } as Format, null);
  expect(options.finished_since).toBe(new Date(2026, 11, 1).toISOString());
  expect(options.finished_until).toBe(new Date(2026, 11, 28).toISOString());
  expect(options.classes).toEqual(["car", "bus"]);
  const classes = [
    { id: "car", name: "Car" },
    { id: "bus", name: "Bus" },
  ];
  const said = describe(options, { classes } as Schemas["LabelSchema"]);
  expect(said).toContain("Tasks finished Dec 1 to 27; only Car and Bus");
});

test("files come along at first where training needs them, if they are here and not many", () => {
  expect(has("yolo", files(1e9))).toBe(true);
  expect(has("yolo", files(1.2e9))).toBe(false);
  expect(has("yolo", files(1e6, false))).toBe(false);
  expect(has("yolo", null)).toBe(false);
  expect(has("geojson", files(1e6))).toBe(false);
  expect(has("yolo", files(1e6), false)).toBe(false);
  expect(has("geojson", files(1.2e9), true)).toBe(true);
});

/** What each person said has a place in a format or not, and skipping an item is part of it. */
test("takes skipped tasks along only with what everybody said", () => {
  const wanted = { ...USUAL, which: "all", labels: "everybody" } as const;
  const { states, all_labels } = optionsOf(wanted, { holds_everybody: true } as Format, null);
  expect([all_labels, states]).toEqual([true, ["done", "review", "todo", "skipped"]]);
  const others = optionsOf(wanted, { holds_everybody: false } as Format, null);
  expect([others.all_labels, others.states]).toEqual([false, ["done", "review", "todo"]]);
});

test("pairs are left out only in the format that has pairs, and the list of exports says so", () => {
  const wanted = { ...USUAL, votes: 2, unless: "bad" };
  const options = optionsOf(wanted, { id: "trl_preference" } as Format, null);
  expect([options.min_votes, options.leave_out_if]).toEqual([2, "bad"]);
  const questions = [{ id: "bad", title: "Are both too bad?" }];
  const said = describe(options, { questions } as Schemas["LabelSchema"]);
  expect(said).toContain("pairs on which at least 2 people agree");
  expect(said).toContain("without those where “Are both too bad?” is yes");
  const others = optionsOf(wanted, { id: "answers_table" } as Format, null);
  expect([others.min_votes, others.leave_out_if]).toEqual([0, null]);
});

test("episodes that are no good example are left out of what goes back to LeRobot", () => {
  const options = optionsOf({ ...USUAL, onlyIf: "keep" }, { id: "lerobot" } as Format, null);
  expect(options.keep_if).toBe("keep");
  const questions = [{ id: "keep", title: "Should a robot learn from it?" }];
  const said = describe(options, { questions } as Schemas["LabelSchema"]);
  expect(said).toContain("without those where “Should a robot learn from it?” is no");
});
