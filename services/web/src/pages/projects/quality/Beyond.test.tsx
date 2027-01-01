import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { BeyondChance } from "./Beyond";

vi.mock("@/shell/project", () => ({ useProject: () => ({ workflow: { labels_per_item: 2 } }) }));

const SURE = {
  value: 0.94,
  low: 0.92,
  high: 0.96,
  coefficient: "krippendorff_alpha",
  level: "nominal",
  by_chance: 0.06,
  agreement: 0.95,
  item_count: 400,
  more_items: null,
};
const quality = { agreement: 0.95, classes: [{ class_id: "q", agreement: 0.95, item_count: 400 }] };

function said(more: object): string {
  const data = { ...quality, suggestions: null, ...more } as unknown as Schemas["Quality"];
  return render(<BeyondChance data={data} />).container.textContent ?? "";
}

it("says how much of the agreement is more than luck, also with one question", () => {
  expect(said({ beyond_chance: SURE })).toBe(
    "0.94 beyond chance, surely between 0.92 and 0.96. Two people who guess would agree 6% of the time. ",
  );
});

it("says that it is too early to say, and how many tasks more it takes", () => {
  const wide = { ...SURE, value: 0.6, low: 0.37, high: 0.81, more_items: 770 };
  expect(said({ beyond_chance: wide })).toContain(
    "may lie anywhere between 0.37 and 0.81: too few tasks to say.",
  );
  expect(said({ beyond_chance: wide })).toContain(
    "About 770 more tasks labeled by two people would settle it to within 0.10.",
  );
  expect(said({ beyond_chance: { ...SURE, item_count: 6 } })).toContain("6 tasks are too few");
});

it("sets apart the tasks for which somebody saw suggestions", () => {
  const alone = { ...SURE, value: 0.9, low: 0.85, high: 0.94 };
  const suggestions = { item_count: 122, agreement: 0.91, beyond_chance: alone };
  expect(said({ beyond_chance: SURE, suggestions, suggested_items: 805 })).toContain(
    "On 805 of these tasks somebody started from suggestions of a model. On the other 122, people agree 91%. That is 0.90 beyond chance",
  );
});
