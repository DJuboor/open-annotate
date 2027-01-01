/** Going from one task to the next, in the pages that people use. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BrowserRouter, Link, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, queries, type Schemas } from "@/api/client";
import { ToastHost, TooltipProvider } from "@/ui";
import "./audio/AudioEditor"; // at hand at once, where the page would load it first
import { useEditor, useSession } from "./context";
import { EditorPage, QueuePage } from "./EditorPage";
import { EditorFrame } from "./Frame";
import { leaveDone } from "./JustDone";
import { MemoryServer } from "./memory";
import { NotLoaded } from "./NotLoaded";
import type { Workspace } from "./types";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));
vi.mock("./text/TextEditor", () => ({
  default: function Editor() {
    const session = useSession();
    return (
      <EditorFrame>
        <button type="button" onClick={() => session.answer("clear", true)}>
          Answer
        </button>
      </EditorFrame>
    );
  },
}));

vi.mock("./series/SeriesEditor", () => ({
  default: function Editor() {
    const isReady = useEditor((s) => s.workspace.item.state === "ready");
    return (
      <EditorFrame>
        {isReady ? "The recording" : <NotLoaded>Check your connection</NotLoaded>}
      </EditorFrame>
    );
  },
}));

const ONE_TO_LABEL: Partial<Schemas["MyWork"]> = {
  project_id: "p",
  project_name: "Cars",
  to_annotate: 1,
  assigned_to_annotate: 0,
  to_review: 0,
  assigned_to_review: 0,
  submitted_today: 0,
  due_at: null,
  up_next: [],
};

let server: MemoryServer;
/** What else is asked for: the next task, and what somebody has to do. */
let work: Partial<Schemas["MyWork"]>[];

const PROJECT = {
  id: "p",
  name: "Cars",
  org_id: "o",
  permissions: ["task.annotate"],
} as Schemas["ProjectDetail"];
const add = (id: string) =>
  server.add(PROJECT, {
    task: { id, state: "todo", round: 1 },
    project: { id: "p", name: "Cars", instructions: "", workflow: {} },
    item: { id: `item ${id}`, key: `${id}.txt`, modality: "text", content: null, metadata: {} },
    response_order: [],
    former_parts: [],
    label_schema: { questions: [{ id: "clear", title: "Clear?", type: "boolean" }] },
    work: { id: `work ${id}`, stage: "annotate", state: "active", version: 0, active_ms: 0 },
    annotations: [],
    others: [],
    comments: [],
  } as unknown as Workspace);

beforeEach(async () => {
  server = new MemoryServer();
  server.projects.set("p", PROJECT);
  work = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/next") && server.online) {
      const { skip_task_id: skip } = await request.json();
      const next = [...server.tasks].find(([id, task]) => !task.submitted && id !== skip)?.[1];
      return next ? Response.json(next.workspace()) : new Response(null, { status: 204 });
    }
    if (path.endsWith("/me/work")) return Response.json(work);
    if (path.endsWith("/me/tasks")) return Response.json([]);
    if (path.endsWith("/me/finished")) return Response.json({ items: [] });
    return server.answer(request);
  });
  window.history.pushState({ idx: 0 }, "", "/projects/p");
  await queries.fetchQuery(api.queryOptions("get", "/me", {}));
  render(
    <QueryClientProvider client={queries}>
      <BrowserRouter>
        <TooltipProvider>
          <ToastHost />
          <Routes>
            <Route
              path="/projects/:projectId"
              element={
                <>
                  <Link to="/projects/p/label">Label</Link>
                  <Link to="/tasks/a">Open a</Link>
                  <Link to="/tasks/b">Open b</Link>
                </>
              }
            />
            <Route path="/projects/:projectId/label" element={<QueuePage />} />
            <Route path="/tasks/:taskId" element={<EditorPage />} />
          </Routes>
        </TooltipProvider>
      </BrowserRouter>
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  leaveDone();
  queries.clear();
  vi.unstubAllGlobals();
});

const at = (name: string) => screen.findByRole("group", { name: `${name}.txt` });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

/** Given a task that was submitted, taken back and submitted again, one step leaves the work. */
it("leaves with one press, also after an Undo", async () => {
  add("a");
  add("b");
  fireEvent.click(screen.getByText("Label"));
  const first = await at("a");
  await vi.waitFor(() => expect(document.activeElement).toBe(first)); // a screen reader says it
  press("Submit");
  await at("b");
  press("Undo: Submitted");
  await at("a");
  press("Submit");
  await at("b");
  press("Leave");
  await screen.findByText("Label");
  expect(window.location.pathname).toBe("/projects/p");
});

/** Given a task that was submitted, its Undo stands until something changes in the next one. */
it("forgets what was done with the first change", async () => {
  add("a");
  add("b");
  fireEvent.click(screen.getByText("Label"));
  await at("a");
  press("Submit");
  await at("b");
  expect(screen.queryByRole("button", { name: "Undo: Submitted" })).not.toBeNull();
  press("Answer");
  expect(screen.queryByRole("button", { name: "Undo: Submitted" })).toBeNull();
});

/** Given a single task that was submitted, the message about it does not lie over the next one. */
it("takes the message about a task away when another one opens", async () => {
  add("a");
  add("b");
  fireEvent.click(screen.getByText("Open a"));
  await at("a");
  press("Submit");
  const next = await screen.findByText("Open b");
  expect(screen.queryByText("Submitted")).not.toBeNull();
  fireEvent.click(next);
  await at("b");
  expect(screen.queryByText("Submitted")).toBeNull();
});

/** Given the end of a queue, the button for work that came in there opens it. */
it("opens what came in while the page said that nothing is left", async () => {
  work = [ONE_TO_LABEL];
  fireEvent.click(screen.getByText("Label"));
  await screen.findByText("Nothing is left to label");
  add("a");
  fireEvent.click(await screen.findByRole("link", { name: "Label 1 task of Cars" }));
  await at("a");
});

/** Given somebody who may export the labels, the end leads there, also beside other work. */
it("leads to the project and to its export at the end", async () => {
  server.projects.set("p", { ...PROJECT, permissions: ["task.annotate", "labels.export"] });
  work = [ONE_TO_LABEL];
  fireEvent.click(screen.getByText("Label"));
  const leadsTo = async (name: string) =>
    (await screen.findAllByRole("link", { name }))[0]!.getAttribute("href");
  expect(await leadsTo("Label 1 task of Cars")).toBe("/projects/p/label");
  expect(await leadsTo("Cars")).toBe("/projects/p");
  expect(await leadsTo("Export the labels")).toBe("/projects/p/export");
});

/**
 * Given no connection, the task that was taken ahead opens at once. After that the page waits, and
 * goes on by itself. The server gets everything once.
 */
it("goes on without a connection as far as it can", async () => {
  for (const id of ["a", "b", "c"]) add(id);
  fireEvent.click(screen.getByText("Label"));
  await at("a");
  await vi.waitFor(() => expect(server.requests).toContain("GET /projects/p"));
  await act(() => new Promise((done) => setTimeout(done, 700))); // the next one is taken by now
  server.online = false;
  press("Answer");
  press("Submit");
  await at("b");
  expect(screen.queryByText("Submitted, not sent yet")).not.toBeNull();
  press("Answer");
  press("Submit");
  await screen.findByText(/^This is submitted as soon as there is a connection/);
  press("Undo: Submitted");
  await at("b");
  expect(screen.queryByText(/^Brought back/)).toBeNull(); // who took it back knows that
  press("Submit");
  await screen.findByText(/^This is submitted as soon as there is a connection/);
  expect([...server.tasks.values()].map((t) => t.submitted)).toEqual([false, false, false]);

  server.online = true;
  server.requests.length = 0;
  act(() => void window.dispatchEvent(new Event("online")));
  await at("c");
  expect(screen.queryByText("Submitted")).not.toBeNull();
  expect(server.requests.filter((r) => r.endsWith("/submit")).sort()).toEqual([
    "POST /tasks/a/submit",
    "POST /tasks/b/submit",
  ]);
});

/** Given a file that the server still prepares, nobody has to check anything: it opens by itself. */
it("waits for a file that is being prepared", async () => {
  const { item } = add("a").start;
  Object.assign(item, { modality: "series", state: "processing" });
  fireEvent.click(screen.getByText("Label"));
  await screen.findByText(/It opens by itself/);
  expect(screen.queryByText("Check your connection")).toBeNull();
  item.state = "ready";
  await screen.findByText("The recording", {}, { timeout: 4000 });
});

/** Given sound that the server still reads, nothing could be marked in it. So that waits as well. */
it("waits for sound that is being prepared", async () => {
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  Object.assign(add("a").start.item, { modality: "audio", state: "processing" });
  fireEvent.click(screen.getByText("Label"));
  await screen.findByText(/It opens by itself/);
  expect(screen.queryByRole("application")).toBeNull();
});
