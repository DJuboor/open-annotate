import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { queries } from "@/api/client";
import { carry } from "./carry";
import MoveIn from "./MoveIn";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o1" }) }));
vi.mock("@/lib/leave", () => ({ useLeaving: () => undefined }));
vi.mock("@/shell/Jobs", () => ({ useJob: () => null, isRunning: () => false }));
const take = vi.hoisted(() => vi.fn());
vi.mock("@/pages/datasets/add/useIntake", () => ({
  useMoveIn: () => () => undefined,
  useBeginning: () => ({ problem: null, isTaking: false, take }),
}));
vi.mock("./send", async (original) => ({
  ...(await original<object>()),
  sort: async () => ({ labels: { name: "a.json", title: "a", blob: new Blob(["{}"]) }, media: [] }),
  send: async () => "upload://o1/a.json",
  sendMedia: async () => [],
  mediaNames: () => [],
  mediaBytes: () => 0,
}));

const FOUND = {
  format_name: "COCO JSON",
  modality: "image",
  items: 5,
  labels: 9,
  finished: 3,
  checked: 0,
  suggested: 0,
  empty_items: 2,
  unlisted: 0,
  at_places: 0,
  has_talk: false,
  missing: 0,
  missing_examples: [],
  addresses: 0,
  buckets: [],
  problems: [],
  people: [] as object[],
  people_count: 0,
  examples: [],
  counts: [],
  complete: true,
  label_schema: { classes: [], questions: [] },
};
const JO = { id: "jo", name: "Jo Berg", email: "jo@example.com", has_account: true };
let found = FOUND;
let refusal: string | null = null;
let made: Record<string, unknown> | null = null;

beforeEach(() => {
  found = FOUND;
  refusal = null;
  made = null;
  const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal("fetch", async (request: Request) => {
    if (refusal) return Response.json({ code: "no_labels", message: refusal }, { status: 422 });
    if (request.url.endsWith("/preview")) return Response.json(found);
    if (request.url.endsWith("/members")) return Response.json([{ role: "annotator", user: JO }]);
    if (request.method === "GET") return Response.json([]);
    made = await request.json();
    return Response.json({ id: "j1" }, { status: 202 });
  });
});
afterEach(() => {
  queries.clear();
  vi.unstubAllGlobals();
});

const open = (address = "/projects/import") =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter initialEntries={[address]}>
        <MoveIn />
      </MemoryRouter>
    </QueryClientProvider>,
  );

/** Drop a file on the first step, where people say which tool they come from. */
async function drop() {
  open();
  const entry = { name: "a.json", fullPath: "/a.json", isFile: true };
  const file = (done: (file: File) => void) => done(new File(["{}"], "a.json"));
  const items = [{ webkitGetAsEntry: () => ({ ...entry, file }) }];
  fireEvent.drop(document, { dataTransfer: { types: ["Files"], items } });
  await screen.findByText("5 items and 9 labels");
}

test.each([
  ["2 without labels", { empty: "todo", labeled: "done" }],
  ["Nothing", { empty: "done", labeled: "done" }],
  ["All, starting from these labels", { empty: "todo", labeled: "todo" }],
])("a file dropped on the first step is read, and %s is still to label", async (name, choices) => {
  await drop();
  expect(screen.getByRole("radio", { name: "2 without labels" }).ariaChecked).toBe("true");
  fireEvent.click(screen.getByRole("radio", { name }));
  fireEvent.click(screen.getByText("Create project"));
  await waitFor(() => expect(made).toMatchObject(choices));
});

test("labels that came with a map are a start, because nobody knows what is complete", async () => {
  found = { ...FOUND, finished: 0, empty_items: 0, unlisted: 5, at_places: 9 };
  await drop();
  fireEvent.click(screen.getByText("Create project"));
  await waitFor(() => expect(made).toMatchObject({ empty: "todo", labeled: "todo" }));
});

test("whom people name in the preview is sent, and all others stay names", async () => {
  const user = { ...JO, id: "sven", name: "Sven Dahl" };
  found = {
    ...FOUND,
    people_count: 3,
    people: [
      { name: "User 6", items: 27, user: null },
      { name: "sven@example.com", items: 3, user },
      { name: "User 9", items: 2, user: null },
    ],
  };
  await drop();
  expect(screen.getByLabelText("Who is sven@example.com?").textContent).toBe("Sven Dahl");
  expect(screen.getByLabelText("Who is User 9?").textContent).toBe("Not a member");
  fireEvent.click(screen.getByLabelText("Who is User 6?"));
  fireEvent.click(await screen.findByText("Jo Berg"));
  fireEvent.click(screen.getByText("Create project"));
  await waitFor(() => expect(made).toMatchObject({ people: { "User 6": "jo" } }));
  expect(Object.keys(made!.people as object)).toEqual(["User 6"]);
});

test("answers that a table has as numbers get names before anything is made", async () => {
  const options = ["0", "1"].map((id) => ({ id, name: id }));
  const question = { id: "label", title: "Label", type: "select", options };
  const label_schema = { classes: [], questions: [question] };
  const format_name = "Table of answers (Excel, CSV and JSON Lines)";
  found = { ...FOUND, format_name, label_schema } as unknown as typeof FOUND;
  await drop();
  expect(screen.getByText(/^From a table of answers: 3 labeled/)).toBeTruthy();
  const second = screen.getByLabelText("Name of the answer 1");
  fireEvent.change(second, { target: { value: "" } });
  expect(screen.getByText<HTMLButtonElement>("Create project").closest("button")!.disabled).toBe(
    true,
  );
  fireEvent.change(second, { target: { value: "Leaf rust" } });
  fireEvent.click(screen.getByText("Create project"));
  const named = [options[0], { id: "1", name: "Leaf rust" }];
  await waitFor(() =>
    expect(made).toMatchObject({ label_schema: { questions: [{ id: "label", options: named }] } }),
  );
});

test("files whose labels nobody can read go on without them", async () => {
  // Given a recording that was dropped on another page, with its labels in a format of its own.
  refusal = "None of the formats fits this file";
  const files = ["a.wav", "a.json"].map((path) => ({ path, file: new File(["{}"], path) }));
  carry(files);
  open("/projects/import?from=folder");
  expect((await screen.findByRole("alert")).textContent).toContain(refusal);
  fireEvent.click(screen.getByRole("button", { name: "Go on without the labels" }));
  expect(take).toHaveBeenCalledWith(files, true);
});
