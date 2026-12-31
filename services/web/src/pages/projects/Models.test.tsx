import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import Models from "./Models";

const project = {
  ...{ id: "p", modality: "image", covers: [], member_count: 1 },
  ...{ label_schema: { classes: [{ id: "car", name: "Car" }] }, workflow: { blind_percent: 100 } },
};
vi.mock("@/shell/project", () => ({ useProject: () => project, useCanInProject: () => true }));
vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));

beforeEach(() => {
  const found = {
    ...{ origin: "M", computed_at: "2026-12-01T10:00:00Z", suggested: 20, open: 8, compared: 12 },
    ...{ needed: 100, unanswered: 0, in_review: 0, lacking: [], points: [], questions: [] },
    examples: [
      { task: { id: "t", item_key: "t.jpg" }, sureness: 0.9, is_right: true, answers: [] },
    ],
  };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/models")) return Response.json({ models: [], job: null, rest: null });
    if (path.endsWith("/evaluations")) return Response.json([{ origin: "M", last_at: "" }]);
    if (path.endsWith("/first-pass")) return Response.json(found);
    return Response.json({ possible: false, models: [], questions: [], items: [], next: null });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  queries.clear();
});

const show = (search = "") =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter initialEntries={[`/${search}`]}>
        <TooltipProvider>
          <Models />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

/** Given a switch that hides what models said, the steps do not say that people start from it. */
it("says whether people see the labels of a model", async () => {
  project.workflow.blind_percent = 100;
  const { unmount } = show();
  await screen.findByText("Without seeing its labels");
  expect(screen.queryByText(/start from its labels|to correct/)).toBeNull();
  unmount();
  project.workflow.blind_percent = 5;
  show();
  await screen.findByText("They start from its labels");
  expect(screen.queryByText("Without seeing its labels")).toBeNull();
});

/** Given boxes to draw, no picture is right or wrong as a whole: the way goes to the numbers. */
it("leads from the labels of a model to how good they are", async () => {
  show("?look=wrong");
  const link = await screen.findByRole("link", { name: "See how good its labels are" });
  expect(link.getAttribute("href")).toBe("/projects/p/quality/model?origin=M");
  expect(screen.queryByText(/^(Wrong|Right) \(/)).toBeNull();
});
