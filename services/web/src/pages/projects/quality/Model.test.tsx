import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import Model from "./Model";

const project = {
  id: "p",
  modality: "image",
  label_schema: { classes: [{ id: "car", kinds: ["bbox"] }] },
};
vi.mock("@/shell/project", () => ({ useProject: () => project, useCanInProject: () => true }));
afterEach(() => {
  vi.unstubAllGlobals();
  queries.clear();
});

/** Given a page set to a confidence of 0.6, each picture opens with the boxes that count there. */
it("opens pictures with what the model is sure enough of", async () => {
  const task = (id: string) => ({ id, item_key: `${id}.jpg`, thumb_url: null });
  const none = { classes: [], questions: [], mixups: [], uses: [], confusion: [] };
  const counts = { computed_at: "2026-12-01T10:00:00Z", task_count: 9, total_tasks: 9 };
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/evaluations"))
      return Response.json([{ origin: "M", task_count: 9, last_at: "" }]);
    if (pathname.endsWith("/evaluation/tasks"))
      return Response.json([{ task: task("missed"), count: 1 }]);
    return Response.json({ ...none, ...counts, origin: "M", worst: [task("worst")] });
  });
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter initialEntries={["/?confidence=0.60&cell=|car|-"]}>
        <TooltipProvider>
          <Model />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  for (const name of ["worst", "missed"]) {
    const link = await vi.waitFor(() => {
      const found = document.querySelector(`a[href^="/tasks/${name}?"]`);
      expect(found).not.toBeNull();
      return found!;
    });
    expect(link.getAttribute("href")).toBe(`/tasks/${name}?compare=M&sure=0.6`);
  }
});

/** Given what the server measured for a video, the page says it in words and with its paper name. */
it("reports what papers do for this kind of data, and only that", async () => {
  Object.assign(project, { modality: "video" });
  const none = { classes: [], questions: [], mixups: [], uses: [], confusion: [], worst: [] };
  const counts = { computed_at: "2026-12-01T10:00:00Z", task_count: 9, total_tasks: 9 };
  const measure = (name: string, value: number, class_id: string | null = null) => ({
    name,
    value,
    class_id,
    of: 100,
  });
  const measures = [
    measure("identity", 0.912),
    measure("identity", 0.4, "car"),
    measure("overlap", 0.7),
    measure("voxels", 0.9),
  ];
  vi.stubGlobal("fetch", async (request: Request) =>
    new URL(request.url).pathname.endsWith("/evaluations")
      ? Response.json([{ origin: "M", task_count: 9, last_at: "" }])
      : Response.json({ ...none, ...counts, origin: "M", measures }),
  );
  const { findByText, container } = render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <Model />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const row = (await findByText("IDF1")).closest("li")!;
  expect(row.textContent).toContain("In 91% of the frames they follow the same object as one.");
  expect(row.textContent).toContain("91.2%");
  expect(container.textContent).not.toMatch(/Dice|Mean overlap|40/);
});
