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

it("says how much of the agreement is more than luck, and where the number surely lies", () => {
  expect(said({ beyond_chance: SURE })).toBe("0.94 beyond chance (0.92 to 0.96) ");
});

it("says that it is too early to say", () => {
  const wide = { ...SURE, value: 0.6, low: 0.37, high: 0.81, more_items: 770 };
  expect(said({ beyond_chance: wide })).toContain("(0.37 to 0.81), too few tasks");
  expect(said({ beyond_chance: { ...SURE, item_count: 6 } })).toContain("too few tasks");
});

it("sets apart rare answers, and the tasks without suggestions", () => {
  const rare = { usual: "No", other: "Yes", item_count: 9, agreement: 0.5 };
  const classes = [{ class_id: "q", agreement: 0.95, item_count: 400, rare }];
  expect(said({ beyond_chance: SURE, classes })).toContain("50% on 9 tasks with “Yes”");
  const alone = { ...SURE, value: 0.9, low: 0.85, high: 0.94 };
  const suggestions = { item_count: 122, agreement: 0.91, beyond_chance: alone };
  expect(said({ beyond_chance: SURE, suggestions, suggested_items: 805 })).toContain(
    "91% on 122 tasks without suggestions",
  );
});
