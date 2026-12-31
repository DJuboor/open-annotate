import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { waiting } from "@/editor/later";
import { TooltipProvider } from "@/ui";
import Home from "./Home";

const may = vi.hoisted(() => ({ have: [] as string[] }));
vi.mock("@/shell/me", () => ({
  useMe: () => ({ id: "me" }),
  useOrg: () => ({ id: "o", name: "Lab", role: "x" }),
  useCan: (permission: string) => may.have.includes(permission),
}));

const look = { modality: "text", thumb_url: null, preview: "Thank you" };
const project = { id: "p", name: "Emotions", modality: "text", covers: [] };
let found: Record<string, unknown>;
beforeEach(() => {
  queries.clear();
  const nothing = { disputed: [], overdue: [], failed_jobs: [], sure_models: [], activity: [] };
  found = {
    overview: { asked: [], ...nothing },
    projects: [{ ...project, progress: { total: 20, done: 5 } }],
  };
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/jobs")) return Response.json({ items: [], next: null });
    const name = searchParams.has("archived") ? "archived" : pathname.split("/").at(-1)!;
    return Response.json(found[name] ?? []);
  });
});
afterEach(() => void vi.unstubAllGlobals());

const show = () =>
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <RouterProvider router={createMemoryRouter([{ path: "/", element: <Home /> }])} />
      </TooltipProvider>
    </QueryClientProvider>,
  );

const linkTo = async (name: string | RegExp) =>
  (await screen.findByRole("link", { name })).getAttribute("href");

const answered = {
  ...look,
  task_id: "t",
  project_id: "p",
  project_name: "Emotions",
  item_key: "one",
  answer: "It is joy",
  answered_by: { id: "n", name: "Nora" },
  answered_at: "2026-12-28T08:00:00Z",
};

const work = {
  project_id: "p",
  project_name: "Emotions",
  modality: "text",
  permissions: ["task.annotate"],
  to_annotate: 15,
  in_progress: 0,
  to_review: 0,
  returned: 0,
  submitted_today: 5,
  assigned_to_annotate: 0,
  assigned_to_review: 0,
  due_at: null,
  priority: 10,
  many_at_a_time: true,
  up_next: [look],
};

it("tells whoever labels what was answered, what they finished, and both ways to go on", async () => {
  may.have = [];
  found.answers = [{ ...answered, stage: "annotate" }];
  found.work = [work];
  show();
  expect(await linkTo("It is joy")).toBe("/tasks/t?stage=annotate&comments");
  expect(await linkTo("You finished 5 tasks today")).toBe("/finished");
  expect(await linkTo("Emotions")).toBe("/projects/p");
  expect(await linkTo("Many at a time, Emotions")).toBe("/projects/p/grid");
  expect(screen.queryByText(/priority 10/)).not.toBeNull();
});

it("leads whoever manages a project to the comments without an answer", async () => {
  may.have = ["projects.all", "project.create"];
  const asked = { project_id: "p", project_name: "Emotions", task_id: "t", looks: [look] };
  const kim = { asked_by: { id: "k", name: "Kim" }, body: "Joy or not?" };
  found.overview = { ...(found.overview as object), asked: [{ ...asked, ...kim, count: 3 }] };
  show();
  expect(await linkTo("Answer: 3 comments without an answer")).toBe(
    "/projects/p/tasks?comments=unanswered",
  );
  expect(screen.queryByText(/Kim: “Joy or not\?”/)).not.toBeNull();
});

it("shows the first project large, with the way into its work", async () => {
  may.have = ["projects.all", "project.create"];
  const progress = { total: 20, done: 5, todo: 15, review: 0 };
  found.projects = [{ ...project, progress, people: [], priority: 0 }];
  found.work = [{ ...work, to_annotate: 15 }];
  show();
  expect(await linkTo("Label 15 tasks of Emotions")).toBe("/projects/p/label");
  expect(screen.queryByText("15 to label")).not.toBeNull();
  expect(screen.getByRole("link", { name: "Label 15 tasks of Emotions" }).textContent).toBe(
    "Start labeling",
  );
});

it("shows the reports to somebody who reads numbers and has no tasks", async () => {
  may.have = ["analytics.read"];
  show();
  expect(await linkTo("Open the reports")).toBe("/reports");
  expect(await linkTo("Emotions")).toBe("/projects/p/quality");
  expect(screen.queryByText(/You are in no project yet/)).toBeNull();
});

it("shows somebody who may only look how far their projects are, and what was answered", async () => {
  may.have = [];
  found.answers = [{ ...answered, stage: null }];
  show();
  expect(await linkTo("Emotions")).toBe("/projects/p");
  expect(await linkTo("It is joy")).toBe("/projects/p/tasks?task=t");
  expect(screen.queryByText("25% of 20 tasks done")).not.toBeNull();
  expect(screen.queryByText(/Nothing to do right now/)).toBeNull();
  expect(screen.queryByRole("link", { name: "Open the reports" })).toBeNull();
});

it("says that finished work waits for a connection, and does not offer it again", async () => {
  may.have = [];
  const begun = { ...look, project_id: "p", project_name: "Emotions", item_key: "one" };
  const task = { ...begun, stage: "annotate", returned: false, since: "2026-12-28T08:00:00Z" };
  found.tasks = [{ ...task, task_id: "t" }];
  waiting.setState(new Set(["t"]), true);
  show();
  expect(await screen.findByText("1 finished task not sent yet")).not.toBeNull();
  expect(screen.queryByRole("link", { name: "Continue" })).toBeNull();
  act(() => waiting.setState(new Set(), true)); // sent, and handed out again
  expect(await linkTo("Continue")).toBe("/tasks/t?stage=annotate&queue");
  expect(screen.queryByText("1 finished task not sent yet")).toBeNull();
});
