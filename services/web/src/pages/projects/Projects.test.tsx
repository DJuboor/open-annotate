/** What Projects and Home say when every project is archived, and the way out of the samples. */
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { ConfirmHost, TooltipProvider } from "@/ui";
import Home from "../home/Home";
import Projects from "./Projects";

const may = vi.hoisted(() => ({ all: true }));
vi.mock("@/shell/me", () => ({
  useMe: () => ({ id: "me" }),
  useOrg: () => ({ id: "o", name: "Lab", role: "x" }),
  useCan: () => may.all,
}));

const overview = {
  asked: [],
  disputed: [],
  overdue: [],
  failed_jobs: [],
  sure_models: [],
  activity: [],
};
let archived: object[];
beforeEach(() => {
  queries.clear();
  archived = [1, 2].map((n) => ({ id: `${n}`, name: `P${n}`, modality: "image", covers: [] }));
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/overview")) return Response.json(overview);
    if (pathname.endsWith("/jobs")) return Response.json({ items: [], next: null });
    return Response.json(searchParams.get("archived") === "true" ? archived : []);
  });
});
afterEach(() => void vi.unstubAllGlobals());

const show = (page: ReactNode) =>
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <RouterProvider router={createMemoryRouter([{ path: "/", element: page }])} />
      </TooltipProvider>
    </QueryClientProvider>,
  );

it("tells who runs projects how many are archived, and offers to show them", async () => {
  may.all = true;
  const { unmount } = show(<Home />);
  const link = await screen.findByRole("link", { name: "Show them" });
  expect(link.parentElement?.textContent).toBe("2 projects are archived. Show them");
  unmount();
  show(<Projects />);
  await screen.findByRole("heading", { name: "No project is in use" });
  expect(screen.queryByText("2 projects are archived.")).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Show what is archived" })).not.toBeNull();
});

it.each([
  ["Projects", <Projects key="p" />, "No projects yet"],
  ["Home", <Home key="h" />, "You are in no project yet"],
])("tells who labels on %s that their projects are finished", async (_, page, before) => {
  may.all = false;
  const { unmount } = show(page);
  await screen.findByRole("heading", { name: "Your projects are finished" });
  unmount();
  queries.clear();
  archived = [];
  show(page);
  await screen.findByRole("heading", { name: before });
});

it("deletes all samples after one question, and no other project", async () => {
  may.all = true;
  const progress = { total: 1, done: 0, todo: 1, review: 0 };
  const named = (id: string, is_sample: boolean) => ({
    ...{ id, name: `P ${id}`, modality: "image", covers: [], people: [], progress, is_sample },
    created_at: "2026-01-01T00:00:00Z",
  });
  let projects = [named("mine", false), named("a", true), named("b", true)];
  const deleted: string[] = [];
  vi.stubGlobal("fetch", async ({ url, method }: Request) => {
    const { pathname, searchParams } = new URL(url);
    if (method !== "DELETE") return Response.json(pathname.endsWith("/projects") ? projects : []);
    const id = pathname.split("/").at(-1)!;
    deleted.push(`${id}: ${searchParams.get("confirm")}`);
    projects = projects.filter((p) => p.id !== id);
    return new Response(null, { status: 204 });
  });
  show(
    <>
      <Projects />
      <ConfirmHost />
    </>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Delete all 2" }));
  await screen.findByRole("dialog", { name: "Delete 2 sample projects?" });
  fireEvent.click(screen.getByRole("button", { name: "Delete 2 samples" }));
  await waitFor(() => expect(deleted).toEqual(["a: P a", "b: P b"]));
  await waitFor(() => expect(screen.queryByText(/samples to try/)).toBeNull());
  expect(screen.queryByText("P mine")).not.toBeNull();
});
