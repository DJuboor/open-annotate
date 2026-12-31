import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { Batches } from "./Batches";

vi.mock("@/shell/me", () => ({ useCan: () => true }));
vi.mock("@/shell/project", () => ({
  useProject: () => ({ id: "p" }),
  useCanInProject: () => true,
}));

beforeEach(() => {
  vi.stubGlobal("fetch", async () =>
    Response.json([
      {
        ...{ id: "b", name: "November", priority: 0, due_at: null, created_at: "2026-12-01" },
        progress: { total: 13, todo: 13, review: 0, done: 0 },
        job: {
          state: "done",
          result: { dataset_id: "d", added: 13, failed: 1, another_kind: { image: 1 } },
        },
      },
    ]),
  );
});
afterEach(() => void vi.unstubAllGlobals());

/** Given a batch from a folder with papers and a photo, a link begins a project for the photo. */
it("says what a batch left out by kind, and leads to a project for that", async () => {
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <Batches />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText(/Left out: 1 could not be opened. 1 image is not in this project\./);
  const link = screen.getByRole("link", { name: "New project for images" });
  const { searchParams } = new URL(link.getAttribute("href")!, "http://here");
  expect(searchParams.get("dataset")).toBe("d");
  expect(JSON.parse(searchParams.get("filter")!)).toEqual({ modality: "image" });
});
