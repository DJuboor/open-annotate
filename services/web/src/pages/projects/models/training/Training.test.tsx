import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { useTraining } from "./data";
import { Training } from "./Training";

const project = {
  ...{ id: "p", modality: "image", covers: [] },
  ...{ label_schema: { classes: [] }, workflow: {} },
};
vi.mock("@/shell/project", () => ({ useProject: () => project, useCanInProject: () => true }));
vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));

const car = { id: "car", name: "Car", objects: 9, found: 0.6, right: 0.9, ap50: 0.6 };
const score = { ...car, pictures: 5, ap: null, min_confidence: 0.4, alike: null, classes: [car] };
const model = (name: string) => ({
  ...{ id: name, name, connection_id: name, created_at: "2026-12-01T10:00:00Z", pictures: 40 },
  ...{ skipped: 0, seconds: 60, device: "cpu", origin: name, score, comparable: true },
});
const now = { name: "Cars 3", pictures: 50, job: { id: "j", progress: 0 }, training: null };
let found: object;
let asked: { filter: object }[];

beforeEach(() => {
  queries.clear();
  asked = [];
  const models = [model("Cars 2"), model("Cars 1")];
  const rest = { lesson: null, failed: null, labeling: null, needed: 20, possible: true };
  const servers = [{ id: "s", name: "Models" }];
  found = { ...rest, now: null, servers, models, best: null, worst: [] };
  const size = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", () => size);
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/tasks/query")) asked.push(await request.json());
    if (pathname.endsWith("/models/items")) return Response.json({ open: 12, finished: 40 });
    if (request.method === "POST" && pathname.endsWith("/training")) found = { ...found, now };
    return Response.json(pathname.endsWith("/training") ? found : { items: [], next: null });
  });
});
afterEach(() => void vi.unstubAllGlobals());

function Page() {
  const { data } = useTraining("p", true);
  return <main data-scroll>{data && <Training found={data} />}</main>;
}

const show = () =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <Page />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

const files = () =>
  screen.getAllByRole("link", { name: "Download" }).map((a) => a.getAttribute("href"));

/** Given two models, both can be downloaded, also while a third is trained, which is in sight. */
it("keeps every model at hand and shows the training that was started", async () => {
  const scrolled = vi.fn();
  Element.prototype.scrollTo = scrolled; // jsdom has no layout to scroll
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Train again" }));
  const both = ["Cars 2", "Cars 1"].map((id) => `/api/v1/projects/p/training/${id}/file?`);
  expect(files()).toEqual(both);
  await screen.findByRole("button", { name: "Label the other 12 pictures" });
  await screen.findByText("Training a model on your labels");
  expect(files()).toEqual(both);
  await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(0, 0));
});

/** Given a picture in which it found something, that is the large one, and else a mistake. */
it("shows what the model found beside the result", async () => {
  const picture = (id: string) => ({ id, item_key: `${id}.jpg`, thumb_url: null });
  found = { ...found, worst: [picture("bad")] };
  show();
  await screen.findByText(/^It got this one wrong/);
  await vi.waitFor(() => expect(asked[0]!.filter).toEqual({ task_id: "bad", origin: "Cars 2" }));
  found = { ...found, best: picture("good") };
  await queries.invalidateQueries();
  await screen.findByText(/^What it marked in one of them/);
  expect(asked.at(-1)!.filter).toEqual({ task_id: "good", origin: "Cars 2" });
});
