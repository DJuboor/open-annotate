import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import Rest from "./Rest";

const classes = [{ id: "slip", name: "Tool slipped", color: "#D55E00", kinds: ["segment"] }];
vi.mock("@/shell/project", () => ({
  useProject: () => ({ id: "p", label_schema: { classes } }),
  useCanInProject: () => true,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  queries.clear();
});

const picture = Array.from({ length: 128 }, (_, i) => 1 + i);
const job = { id: "j", kind: "project.rest", state: "succeeded", progress: 1 };

/** Given 100 places of which 25 are likely, the border is there, and one cross leaves one out. */
it("suggests the places up to the border, without those that were left out", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    if (request.method === "POST") {
      sent.push(await request.json());
      return Response.json({ ...job, kind: "project.rest.keep", state: "queued" });
    }
    if (pathname.endsWith("/places")) {
      const first = Number(searchParams.get("first"));
      return Response.json(
        Array.from({ length: Math.min(48, 100 - first) }, (_, i) => ({
          ...{ n: first + i, task_id: "t", key: "runs/press.csv", start_ms: 1000 * (first + i) },
          ...{ score: 0.9, picture },
        })),
      );
    }
    if (!pathname.endsWith("/rest")) return Response.json(job);
    return Response.json({
      ...{ job, item_id: "i", task_id: "t", key: "a.csv", class_id: "slip" },
      ...{ start_ms: 5000, end_ms: 5300, recordings: 12, busy: 2, without: 1, unread: 0 },
      ...{ found: 100, count: 100, likely: 25, picture, marks: [0.25, 0.75], kept: null },
    });
  });
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <Rest />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "Suggest 25 places" });
  await screen.findByText(
    /12 open recordings searched.*2 recordings finished or in use.*1 recording without/,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Leave out press.csv, 0:24.0" }));
  await screen.findByRole("button", { name: "Suggest 24 places" });
  // What is beyond the border is shown, and cannot be left out a second time.
  await screen.findByText("press.csv, 0:25.0");
  expect(screen.queryByRole("button", { name: "Leave out press.csv, 0:25.0" })).toBeNull();

  fireEvent.change(screen.getByRole("slider"), { target: { value: "1000" } });
  fireEvent.click(await screen.findByRole("button", { name: "Suggest 99 places" }));
  await waitFor(() => expect(sent).toEqual([{ taken: 100, without: [24] }]));
});
