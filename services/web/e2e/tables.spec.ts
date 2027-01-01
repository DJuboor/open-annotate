/** Tables in documents: from a box that somebody draws to a page that shows the same table. */
import { execFileSync } from "node:child_process";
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
  await dock.getByRole("button", { name: "Merge" }).click();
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
