import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { queries } from "@/api/client";
import { NewFromTable } from "./FromTable";
import type { ImportPreview } from "./Result";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));
vi.mock("@/api/storage", () => ({ put: async () => {}, sentAs: new WeakMap() }));

afterEach(() => {
  queries.clear();
  vi.unstubAllGlobals();
});

const FOUND: Partial<ImportPreview> = {
  count: 3,
  kinds: { text: 3 },
  first_row: "data",
  columns: [
    { name: "Column 1", becomes: "tags", examples: ["ham", "spam"] },
    { name: "Column 2", becomes: "text", examples: ["See you", "Win a prize"] },
  ],
  items: [],
  errors: [],
  notes: [],
};

/** Opens a table of which the server says this, and returns what was asked of it each time. */
function open(name: string, found: Partial<ImportPreview>) {
  const asked: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (!request.url.endsWith("/preview")) return Response.json([{ uri: "upload://o/x" }]);
    asked.push(await request.json());
    return Response.json(found);
  });
  render(
    <QueryClientProvider client={queries}>
      <NewFromTable
        tables={{ files: [{ path: name, file: new File(["x"], name) }] }}
        onDataset={() => {}}
        onCancel={() => {}}
      />
    </QueryClientProvider>,
    { wrapper: MemoryRouter },
  );
  return asked;
}

test("people say whether the first row names the columns, and what no column is", async () => {
  // Given a table that begins with data, both guesses of the server can be taken back.
  Element.prototype.scrollIntoView = () => {}; // jsdom has no layout to scroll
  const asked = open("spam.tsv", FOUND);
  const names = await screen.findByRole("checkbox", { checked: false });
  fireEvent.click(names);
  await waitFor(() => expect(asked.at(-1)).toMatchObject({ first_row: "names", columns: {} }));
  fireEvent.keyDown(screen.getByLabelText("What Column 1 becomes"), { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("option", { name: "Metadata" }), { key: "Enter" });
  await waitFor(() =>
    expect(asked.at(-1)).toMatchObject({ columns: { tags: "", text: "Column 2" } }),
  );
});

test("a table about items that are here says so, and can be taken for items of its own", async () => {
  const columns = [
    { name: "photo", becomes: "id", examples: ["1.jpg"] },
    { name: "site", becomes: "metadata", examples: ["Lyon"] },
    { name: "note", becomes: "nothing", examples: ["dark", "blurred"] },
  ];
  const about = { count: 2, kinds: { image: 2 }, rows_are: "descriptions", missing: 1, columns };
  const asked = open("photos.csv", { ...FOUND, ...about } as Partial<ImportPreview>);
  await screen.findByText("About 2 images that are here");
  screen.getByText(/1 row is about something that is not in this dataset/);
  screen.getByRole("button", { name: "Add this to 2 items" });
  expect(screen.getByLabelText("What note becomes").textContent).toBe("Nothing");
  expect(screen.queryByText("Which column should people label?")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: /Each row describes/ }));
  await waitFor(() => expect(asked.at(-1)).toMatchObject({ rows_are: "items", columns: {} }));
});

test("a table without its files says so, and does not ask for a column", async () => {
  const problem = "This table names files that did not come along, such as 1.jpg";
  const columns = [{ name: "image", becomes: "url", examples: ["1.jpg"] }];
  open("train.csv", { ...FOUND, count: 0, kinds: {}, columns, problem });
  expect((await screen.findByText(problem)).textContent).toBe(problem);
  expect(screen.queryByText("Which column should people label?")).toBeNull();
});
