import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, test, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { ImportResult } from "./Result";

vi.mock("@/shell/me", () => ({ useCan: () => true }));

test("rows that repeat a text are told apart from items that were here", () => {
  const job = { state: "succeeded", result: { created: 2, updated: 0, repeated: 2, failed: 0 } };
  const { container } = render(
    <MemoryRouter>
      <ImportResult job={job as unknown as Schemas["JobOut"]} onAgain={() => {}} />
    </MemoryRouter>,
  );
  expect(container.textContent).toContain("2 items added");
  expect(container.textContent).toContain("2 rows repeat another and are one item with it");
  expect(container.textContent).not.toContain("here already");
});
