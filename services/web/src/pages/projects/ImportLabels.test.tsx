import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { queries } from "@/api/client";
import ImportLabels from "./ImportLabels";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o1" }) }));
vi.mock("@/shell/project", () => ({
  useCanInProject: () => true,
  useProject: () => ({ id: "p1", modality: "image", label_schema: { classes: [], questions: [] } }),
}));
vi.mock("@/shell/Jobs", () => ({ useJob: () => null }));
vi.mock("./export/Tabs", () => ({ ExchangeTabs: () => null }));
vi.mock("./import/send", () => ({
  sort: async () => ({ labels: { name: "labels.json", blob: new Blob(["{}"]) } }),
  send: async () => "upload://o1/labels.json",
}));
vi.mock("./import/DropZone", () => ({
  DropZone: ({ onFiles }: { onFiles: (files: never[]) => void }) => (
    <button type="button" onClick={() => onFiles([])}>
      Drop
    </button>
  ),
}));

afterEach(() => {
  queries.clear();
  vi.unstubAllGlobals();
});

test("a file with labels of people and results of a model brings in both as what they are", async () => {
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return Response.json([]);
    const body = await request.json();
    const isFinal = body.use_as === "final";
    const about = { format: "coco", rows: 5, matched_items: 5, labels: 9, annotations: 9 };
    const lists = { names: [], unknown_classes: [], problems: [], examples: [] };
    const more = { empty_items: 0, complete: true, positions: 0, people_count: 0, shared_items: 0 };
    const counts = { suggested_items: 2, finished: isFinal ? 3 : 0, changes: isFinal ? 5 : 2 };
    const numbers_from = "The numbers stand for the classes of train.json";
    return Response.json({ ...about, ...lists, ...more, ...counts, numbers_from });
  });
  render(
    <QueryClientProvider client={queries}>
      <ImportLabels />
    </QueryClientProvider>,
    { wrapper: MemoryRouter },
  );
  fireEvent.click(screen.getByText("Drop"));
  await screen.findByText("3 tasks become finished, and 2 tasks get these suggestions.");
  expect(screen.getByRole("radio", { name: /^Finished labels/ })).toHaveProperty("checked", true);
  expect(screen.queryByLabelText(/^Name of the model/)).not.toBeNull();
  expect(screen.queryByText("Import labels for 5 tasks")).not.toBeNull();
});

test("the preview is asked for exactly what the import will do", async () => {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET") return Response.json([]);
    const body = await request.json();
    asked.push({ path, body });
    if (!path.endsWith("/preview")) return Response.json({ id: "j1" }, { status: 202 });
    const about = { format: "coco", rows: 4, matched_items: 4, labels: 1, annotations: 1 };
    const lists = { names: [], unknown_classes: [], problems: [], examples: [] };
    const more = { empty_items: 3, changes: body.skip_empty ? 1 : 4, complete: true, positions: 0 };
    return Response.json({ ...about, ...lists, ...more, people_count: 0, shared_items: 0 });
  });
  render(
    <QueryClientProvider client={queries}>
      <ImportLabels />
    </QueryClientProvider>,
    { wrapper: MemoryRouter },
  );
  fireEvent.click(screen.getByText("Drop"));
  fireEvent.click(await screen.findByLabelText(/^Finished labels/));
  await screen.findByText(/^1 task becomes finished/);
  fireEvent.click(screen.getByRole("checkbox"));
  await screen.findByText(/^4 tasks become finished/);
  fireEvent.click(screen.getByText("Import labels for 4 tasks"));
  await waitFor(() => expect(asked.at(-1)!.path).toMatch(/label-imports$/));
  expect(asked.at(-1)!.body).toEqual(asked.at(-2)!.body);
  expect(asked.at(-1)!.body).toMatchObject({ origin: "labels", skip_empty: false });
});

test("people choose which of the pictures of one place get the labels of a map", async () => {
  const asked: (string[] | null)[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return Response.json([]);
    const { pictures } = (await request.json()) as { pictures: string[] | null };
    asked.push(pictures);
    const taken = pictures ?? ["new"];
    const n = taken.length;
    const about = { format: "geojson", rows: n, matched_items: n, labels: 34 * n };
    const name = { name: "46", called: "bed", what: "class", count: 34, id: null, values: [] };
    const lists = { names: [name], unknown_classes: ["bed"], problems: [], examples: [] };
    const more = { annotations: 34 * n, empty_items: 0, complete: true, changes: n, positions: 0 };
    const all = [
      { task_id: "new", key: "December.tif", state: "todo", labels: 34 },
      { task_id: "old", key: "November.tif", state: "done", labels: 34 },
    ].map((p) => ({ ...p, is_chosen: taken.includes(p.task_id) }));
    const first_keys = all.filter((p) => p.is_chosen).map((p) => p.key);
    return Response.json({ ...about, ...lists, ...more, pictures: all, first_keys });
  });
  render(
    <QueryClientProvider client={queries}>
      <ImportLabels />
    </QueryClientProvider>,
    { wrapper: MemoryRouter },
  );
  fireEvent.click(screen.getByText("Drop"));
  expect(await screen.findByLabelText("December.tif")).toHaveProperty("ariaChecked", "true");
  expect(screen.queryByText("bed (46)")).not.toBeNull();
  fireEvent.click(screen.getByLabelText("November.tif"));
  await screen.findByText("December.tif and November.tif");
  expect(asked.at(-1)).toEqual(["new", "old"]);
  fireEvent.click(screen.getByLabelText("December.tif"));
  fireEvent.click(screen.getByLabelText("November.tif"));
  await waitFor(() => expect(asked.at(-1)).toEqual([]));
});

test("who somebody is can be said about a file that is here already", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const jo = { id: "jo", name: "Jo Berg", email: "jo@example.com", has_account: true };
  let sent: Record<string, unknown> | null = null;
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.url.endsWith("/members")) return Response.json([{ role: "annotator", user: jo }]);
    if (request.method === "GET") return Response.json([]);
    const body = await request.json();
    if (!request.url.endsWith("/preview")) {
      sent = body;
      return Response.json({ id: "j1" }, { status: 202 });
    }
    const about = { format: "label_studio", rows: 2, matched_items: 2, labels: 4, annotations: 4 };
    const lists = { names: [], unknown_classes: [], problems: [], examples: [] };
    const user = body.people["User 6"] ? jo : null;
    const people = [{ name: "User 6", items: 2, user }];
    const more = { shared_items: 2, people_count: 1, answers: 4, changed_answers: 0, finished: 2 };
    return Response.json({ ...about, ...lists, ...more, people, complete: true, positions: 0 });
  });
  render(
    <QueryClientProvider client={queries}>
      <ImportLabels />
    </QueryClientProvider>,
    { wrapper: MemoryRouter },
  );
  fireEvent.click(screen.getByText("Drop"));
  const button = await screen.findByRole("button", { name: "Import 0 answers" });
  expect(button).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByLabelText("Who is User 6?"));
  fireEvent.click(await screen.findByText("Jo Berg"));
  const save = await screen.findByRole("button", { name: "Save who labeled" });
  await waitFor(() => expect(save).toHaveProperty("disabled", false));
  fireEvent.click(save);
  await waitFor(() => expect(sent).toMatchObject({ people: { "User 6": "jo" } }));
});
