/** What is said about chosen data with nothing in it that can be labeled. */
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { type Chosen, ChosenPart, NothingToLabel, useChosenCount } from "./DataPicker";

vi.mock("@/shell/me", () => ({}));

type State = "processing" | "ready" | "failed";
let items: { key: string; state: State }[];

beforeEach(() => {
  queries.clear();
  vi.stubGlobal("fetch", async (request: Request) => {
    const body = await request.json();
    const { q, state } = body.filter ?? body;
    const found = items.filter((i) => (!q || i.key.includes(q)) && (!state || i.state === state));
    return Response.json(
      request.url.endsWith("/count")
        ? { count: found.length }
        : { items: found.map(() => ({ error: "This is not a readable PNG" })), next: null },
    );
  });
});
afterEach(() => void vi.unstubAllGlobals());

function Choice({ q }: { q?: string }) {
  const chosen: Chosen = { datasetId: "d", modality: "image", filter: { q }, sample: null };
  const { taken, failed = 0 } = useChosenCount(chosen);
  if (taken === undefined) return null;
  return taken ? <p>{taken} to label</p> : <NothingToLabel chosen={chosen} failed={failed} />;
}
const show = (q?: string) =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <Choice q={q} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

it("keeps counting while a file is prepared, and says why it could not be opened", async () => {
  items = [{ key: "a.png", state: "processing" }];
  show();
  await screen.findByText("1 to label");
  items = [{ key: "a.png", state: "failed" }];
  await screen.findByText(/could not be opened: This is not a readable PNG/, {}, { timeout: 4000 });
});

it("tells files that cannot be opened from a part that matches nothing", async () => {
  items = ["a.png", "b.png", "c.png"].map((key) => ({ key, state: "failed" }));
  const { unmount } = show();
  await screen.findByText(/None of the 3 images could be opened/);
  expect(screen.getByRole("link").getAttribute("href")).toBe("/datasets/d?state=failed");
  unmount();
  show("zzz");
  await screen.findByText(/No item matches/);
});

/** Given a folder with papers and photos, taking the papers says that the photos stay out. */
it("says which files of other kinds are not in the project", async () => {
  items = [{ key: "a.pdf", state: "ready" }];
  const dataset = { id: "d", name: "November", modalities: { document: 14, image: 1, audio: 2 } };
  const chosen: Chosen = { datasetId: "d", modality: "document", filter: {}, sample: null };
  const part = (chosen: Chosen) => (
    <QueryClientProvider client={queries}>
      <ChosenPart chosen={chosen} dataset={dataset as never} onChange={() => {}} />
    </QueryClientProvider>
  );
  const { rerender } = render(part(chosen));
  await screen.findByText("2 recordings and 1 image are not in this project");
  rerender(part({ ...chosen, filter: { q: "ortega" } })); // a part leaves out more than that
  expect(screen.queryByText(/not in this project/)).toBeNull();
});
