import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import Overview from "./Overview";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
const progress = { total: 20, todo: 15, review: 0, done: 5 };
const project = vi.hoisted(() => ({
  ...{ id: "p", org_id: "o", name: "Roofs", modality: "image", covers: [], workflow: {} },
  label_schema: { classes: [], questions: [], relations: [] },
  progress: {},
  permissions: [] as string[],
}));
vi.mock("@/shell/me", () => ({ useCan: () => false }));
vi.mock("@/shell/project", () => ({
  useProject: () => project,
  useCanInProject: (permission: string) => project.permissions.includes(permission),
  hasNothingToLabel: () => false,
}));

let asked: string[];
beforeEach(() => {
  queries.clear();
  asked = [];
  project.progress = progress;
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    const name = new URL(url).pathname.split("/").at(-1)!;
    asked.push(name);
    if (name === "stats") return Response.json({ progress, days: [], people: [] });
    if (name === "doubts") return Response.json({ computed_at: "2026-12-01", doubts: [], open: 0 });
    return Response.json([]);
  });
});
afterEach(() => void vi.unstubAllGlobals());

const show = () =>
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <Overview />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );

it("shows somebody who may only look how far the project is", async () => {
  project.permissions = ["member", "project.read"];
  show();
  expect(await screen.findByText("25%")).not.toBeNull();
  expect(screen.queryByText("How to label")).toBeNull();
  await waitFor(() => expect(asked).toContain("stats"));
  expect(asked).not.toContain("attention"); // Which they may not read.
});

it("shows somebody who reviews what there is to do", async () => {
  project.permissions = ["member", "project.read", "task.annotate", "task.review"];
  show();
  expect(await screen.findByText("How to label")).not.toBeNull();
  expect(screen.queryByText("25%")).toBeNull();
});
