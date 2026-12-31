import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { DraftProvider, DraftSession } from "@/pages/schemas/draft";
import { ProjectRows } from "@/pages/schemas/Projects";
import { Unpublished } from "@/pages/schemas/Publish";
import { TooltipProvider } from "@/ui";
import { Move } from "./Move";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));

const project = {
  id: "p",
  name: "Site photos",
  modality: "image",
  ontology: { ontology_id: "s", version: 1 },
  role: "manager",
  covers: [],
  permissions: ["project.manage"],
};
const gone = {
  kind: "class.removed",
  path: "classes/donut",
  message: "Class “Donut” was removed",
  breaking: true,
  label_count: 3,
  exact: true,
  takers: [{ id: "cake", name: "Cake" }],
};
/** What is left of moving three projects, of which one could not move. */
const job = {
  id: "j",
  kind: "projects.move",
  state: "succeeded",
  result: { moved: 2, failed: [{ id: "c", why: "Somebody archived it in the meantime" }] },
};
let changes: object[];
let sent: string[];
const schema = { classes: [], questions: [], relations: [] };
const detail = {
  id: "s",
  revision: 1,
  latest_version: 1,
  latest: { id: "v1", version: 1, label_schema: schema },
  draft: schema,
  problems: [],
  project_count: 1,
} as unknown as ConstructorParameters<typeof DraftSession>[0];

beforeEach(() => {
  queries.clear();
  sent = [];
  vi.stubGlobal("fetch", async ({ url, method }: Request) => {
    const { pathname, search, searchParams } = new URL(url);
    if (method === "POST") sent.push(decodeURIComponent(pathname.replace("/api/v1", "") + search));
    if (pathname.endsWith("/orgs/o/roles"))
      return Response.json([{ key: "manager", permissions: ["project.manage"] }]);
    if (pathname.endsWith("/versions/v2/projects")) {
      if (method === "GET") return Response.json({ version: 2, changes, misfits: 3 });
      return searchParams.get("confirm") === "true"
        ? Response.json(job, { status: 202 })
        : Response.json({ code: "labels_do_not_fit", message: "3 do not fit" }, { status: 409 });
    }
    if (pathname.endsWith("/jobs/j")) return Response.json(job);
    if (pathname.endsWith("/changes")) return Response.json(changes);
    if (pathname.endsWith("/publish")) return Response.json({ id: "v2", version: 2 });
    if (pathname.endsWith("/ontology/v2"))
      return Response.json({ version: 2, changes, misfits: searchParams.has("moves") ? 0 : 3 });
    if (pathname.endsWith("/ontologies/s")) return Response.json(detail);
    if (pathname.endsWith("/orgs/o/projects"))
      return Response.json(searchParams.has("archived") ? [] : [project]);
    return Response.json(pathname.endsWith("/projects/p") ? project : {});
  });
});
afterEach(() => void vi.unstubAllGlobals());

const show = (page: React.ReactNode) =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>{page}</TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

/** Given a class with labels that is gone, they go to the class that somebody chooses. */
it("moves the labels of a class that is gone to another", async () => {
  Element.prototype.scrollIntoView = () => {}; // jsdom has no layout to scroll
  changes = [gone];
  const onClose = vi.fn();
  show(<Move project={project} to={{ id: "v2", version: 2 }} onClose={onClose} />);
  await screen.findByRole("button", { name: "Use it anyway" });
  const choice = screen.getByRole("combobox");
  fireEvent.keyDown(choice, { key: "Enter" });
  const cake = await screen.findByRole("option", { name: "Give its labels to “Cake”" });
  fireEvent.keyDown(cake, { key: "Enter" });
  fireEvent.click(await screen.findByRole("button", { name: "Use version 2" }));
  await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(sent).toEqual(["/projects/p/ontology/v2?confirm=false&moves=classes/donut:cake"]);
});

const publish = () =>
  show(
    <DraftProvider value={new DraftSession(detail, false)}>
      <Unpublished onDesign={() => {}} />
    </DraftProvider>,
  );

/** Given one project whose labels all fit, publishing moves it too. */
it("publishes and moves the only project in one step", async () => {
  changes = [{ ...gone, breaking: false, label_count: 0 }];
  publish();
  fireEvent.click(await screen.findByRole("button", { name: "Publish and use it in Site photos" }));
  await vi.waitFor(() =>
    expect(sent).toEqual(["/ontologies/s/publish", "/projects/p/ontology/v2"]),
  );
});

/** Given labels that would no longer fit, publishing leaves the project where it is. */
it("only publishes when there is something to decide first", async () => {
  changes = [gone];
  publish();
  await screen.findByText("Class “Donut” was removed");
  await screen.findByText(/until you move it to the new version/);
  screen.getByRole("button", { name: "Publish version 2" });
});

/** Given three projects behind, one answer moves them, and the one that could not is named. */
it("moves all projects with one answer and says which could not", async () => {
  changes = [gone];
  const all = ["a", "b", "c"].map((id) => ({ ...project, id, name: `Site ${id}` }));
  const archived = { ...project, id: "d", archived_at: "2026-01-01" };
  const projects = [...all, archived] as unknown as Parameters<typeof ProjectRows>[0]["projects"];
  show(<ProjectRows projects={projects} hidden={0} latest={{ id: "v2", version: 2 }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Move all 3 to version 2" }));
  await screen.findByText(/3 labels of these projects do not fit version 2/);
  fireEvent.click(screen.getByRole("button", { name: "Use it anyway" }));
  await screen.findByText("1 project could not be moved");
  screen.getByText(/Somebody archived it in the meantime/);
  const path = "/ontologies/s/versions/v2/projects";
  expect(sent).toEqual([path, `${path}?confirm=true`]);
});
