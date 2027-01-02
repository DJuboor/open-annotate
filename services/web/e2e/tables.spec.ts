/** Tables in documents: from a box that somebody draws to a page that shows the same table. */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { components } from "../src/api/schema";
import { drag, expect, type Project, pictureOn, stored, take, test } from "./world";

type Table = components["schemas"]["Table"];

/** What each row of a table on a page says, and which cells go over several places. */
const SHOWN = (table: Element) =>
  [...(table as HTMLTableElement).rows].map((row) =>
    [...row.cells].map((c) => `${c.tagName} ${c.rowSpan}x${c.colSpan} ${c.innerText.trim()}`),
  );

/**
 * Given the line items of an invoice, a box around them has their rows and columns at once. People
 * correct a text, merge two titles and remove a line, and what is exported shows the same table.
 */
test("the line items of an invoice come out as the table they are", async ({ world, browser }) => {
  const { api, page } = world.owner;
  const sample = await world.sample("invoices");
  const { items } = await api.call<components["schemas"]["Page_TaskRow_"]>(
    "POST",
    `/projects/${sample.id}/tasks/query`,
    { limit: 1 },
  );
  const item = await api.call<{ dataset_id: string }>("GET", `/items/${items[0]!.item_id}`);
  const project = await api.call<Project>("POST", `/orgs/${world.orgId}/projects`, {
    name: "Line items",
    modality: "document",
    dataset_id: item.dataset_id,
    workflow: { review_percent: 0 },
    label_schema: {
      classes: [{ id: "items", name: "Line items", color: "#A53C2D", kinds: ["table"] }],
    },
  });
  await world.settled();
  const task = (await world.open(project)).find((t) => t.item_key === "copperline-hardware.pdf")!;
  await take(page, task);
  await expect(page.getByText("Drag a box around the table")).toBeVisible();
  const at = await pictureOn(page);
  const dock = page.getByRole("region", { name: "Line items with 25 rows and 4 columns" });
  await expect(async () => {
    await drag(page, at([40, 250]), at([556, 740]));
    // The words of a page are there a moment after its picture.
    if (!(await dock.isVisible())) await page.getByRole("button", { name: "Undo" }).click();
    await expect(dock).toBeVisible({ timeout: 500 });
  }).toPass();

  const now = await pictureOn(page);
  await page.mouse.click(...now([444, 285])); // $7.90
  await page.keyboard.type("$8.90");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await expect(dock.getByRole("textbox")).toHaveAccessibleName("Text of row 1, column 4");
  await page.keyboard.press("Shift+ArrowLeft");
  await page.getByRole("button", { name: "Merge" }).click();
  await expect(dock.getByRole("columnheader", { name: "Unit price Amount" })).toBeVisible();

  const [label] = await stored(world.owner, task);
  const { row_lines, column_lines, cells } = label!.data as Table;
  expect([row_lines!.length, column_lines!.length, cells.length]).toEqual([24, 3, 99]);
  const shown = await dock.getByRole("table").evaluate(SHOWN);
  expect(shown[0]).toEqual(["TH 1x1 Description", "TH 1x1 Qty", "TH 1x2 Unit price Amount"]);
  expect(shown[1]).toEqual(["LED tube 4 ft, 18 W", "120", "$8.90", "$948.00"].map((t) => `TD 1x1 ${t}`)); // biome-ignore format: one row

  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(page.getByRole("heading", { name: "copperline-hardware.pdf" })).toBeHidden();
  const html = await world.exported(project, "html_tables", (archive) =>
    execFileSync("unzip", ["-p", archive, "html/copperline-hardware*.html"], { encoding: "utf8" }),
  );
  const other = await browser.newPage();
  await other.setContent(html);
  expect(await other.getByRole("table").evaluate(SHOWN)).toEqual(shown);
  await other.close();
});

/** A model server that sees one table on each page, with a title over two columns. */
async function reader() {
  const box = { x: 40, y: 250, w: 516, h: 490 };
  const said: [row: number, column: number, span: number, text: string][] = [
    [0, 0, 1, "Article"],
    [0, 1, 2, "Price"],
    [1, 0, 1, "LED tube"],
    [1, 1, 1, "$7.90"],
    [1, 2, 1, "$948.00"],
  ];
  const cells = said.map(([row, column, column_span, text]) => {
    return { row, column, row_span: 1, column_span, text, header: row ? null : "column" };
  });
  const does = (task: string, kinds: string[]) => {
    return { task, kinds, modalities: ["document"], model: "reader", interactive: true };
  };
  const capabilities = [
    { ...does("layout", ["bbox"]), classes: [{ id: "table", name: "Table" }] },
    does("read", ["bbox", "table"]),
  ];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { task, prompt } = body ? JSON.parse(body) : {};
    const at = { ...box, page: prompt?.page ?? 0 };
    const lines = { row_lines: [60], column_lines: [250, 400], cells };
    const labels =
      task === "layout"
        ? [{ id: "1", class_id: "table", kind: "bbox", confidence: 0.9, data: at }]
        : prompt?.blocks.map((b: { id: string }) => {
            return { id: b.id, class_id: "table", kind: "table", data: { ...at, ...lines } };
          });
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url === "/capabilities" ? { capabilities } : { labels }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

/**
 * Given a model that reads pages and the template for the layout of documents, one key makes a
 * table label with its merged header. A click on a cell of the document leads to that cell, and
 * what somebody corrects there is in the document that is exported.
 */
test("a table that a model read is corrected from the document", async ({ world }) => {
  const { api, page } = world.owner;
  const server = await reader();
  const sample = await world.sample("invoices");
  const [first] = await world.open(sample);
  const item = await api.call<{ dataset_id: string }>("GET", `/items/${first!.item_id}`);
  const templates = await api.call<components["schemas"]["SchemaTemplate"][]>(
    "GET",
    "/schema-templates",
  );
  const project = await api.call<Project>("POST", `/orgs/${world.orgId}/projects`, {
    name: "Pages",
    modality: "document",
    dataset_id: item.dataset_id,
    workflow: { review_percent: 0 },
    label_schema: templates.find((t) => t.id === "document-layout")!.label_schema,
  });
  const model = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/models`, {
    name: "Reader",
    kind: "http",
    url: server.url,
  });
  await api.call("POST", `/models/${model.id}/check`, {});
  await world.settled();
  const task = (await world.open(project)).find((t) => t.item_key === "copperline-hardware.pdf")!;
  await take(page, task);
  await pictureOn(page);
  await expect(page.getByRole("button", { name: "Read this page" }).first()).toBeVisible();
  await page.keyboard.press("Shift+G");
  await page.keyboard.press("Shift+D");
  const whole = page.getByRole("region", { name: "The document as it comes out" });
  await expect(whole.getByRole("columnheader", { name: "Price" })).toHaveAttribute("colspan", "2");
  const at = await pictureOn(page);
  const room = (await page.getByRole("application", { name: /^Picture/ }).boundingBox())!;
  expect(at([0, 0])[0]).toBeGreaterThanOrEqual(room.x); // all of an A4 page beside its text
  expect(at([595, 0])[0]).toBeLessThanOrEqual(room.x + room.width);

  await whole.getByRole("cell", { name: "$7.90" }).click();
  const dock = page.getByRole("region", { name: "Table with 2 rows and 3 columns" });
  await expect(dock.getByRole("textbox")).toHaveAccessibleName("Text of row 2, column 2");
  await page.keyboard.type("$8.90");
  await page.keyboard.press("Enter");
  await expect(whole.getByRole("cell", { name: "$8.90" })).toBeVisible();

  const [label] = await stored(world.owner, task);
  expect(label).toMatchObject({ kind: "table", data: { column_lines: [250, 400] } });
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(page.getByRole("heading", { name: "copperline-hardware.pdf" })).toBeHidden();
  for (const format of ["document_markdown", "document_html"]) {
    const text = await world.exported(project, format, (archive) =>
      execFileSync("unzip", ["-p", archive, "*copperline*"], { encoding: "utf8" }),
    );
    expect(text).toContain('<th colspan="2">Price</th>');
    expect(text).toContain("<td>$8.90</td>");
  }
  server.close();
});
