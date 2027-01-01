import { expect, type Page, test } from "@playwright/test";

const NO_SERVER = /No server is behind this demo/;

/** Opens a dataset from the list of all, and one of its views. */
async function openDataset(page: Page, name: string, view?: "Photos" | "List") {
  await page.goto("demo.html#/datasets");
  await page.getByRole("link", { name: new RegExp(`^${name}`) }).click();
  if (view) await page.getByRole("radio", { name: view }).click();
}

test("somebody tags photos, finds them by the tag, and takes it back", async ({ page }) => {
  await openDataset(page, "Aerial photos", "List");
  const select = page.getByRole("button", { name: "Select", exact: true });
  await select.nth(0).click();
  await select.nth(0).click(); // the first one says something else now
  await page.getByRole("button", { name: /^Add tag/ }).click();
  await page.getByPlaceholder("Find or type a tag").fill("roofs");
  await page.keyboard.press("Enter");
  await expect(page.getByText("2 items tagged roofs")).toBeVisible();
  // The list of tags fades out, and until then there are two options of that name.
  await expect(page.getByPlaceholder("Find or type a tag")).toBeHidden();

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("option", { name: "Tag", exact: true }).click();
  await page.getByRole("option", { name: /^roofs/ }).click();
  await expect(page.getByText("2 images match")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("No item matches")).toBeVisible();
});

test("somebody opens a photo, describes it, and looks at what is like it", async ({ page }) => {
  await openDataset(page, "Aerial photos", "List");
  await page.getByRole("gridcell").first().click();
  // Not just any dialog: the list of tags is one too, and fades out for a moment.
  const item = page.getByRole("dialog", { name: /^photo-/ });
  await item.getByRole("button", { name: /^Add tag/ }).click();
  await page.getByPlaceholder(/type a tag/).fill("pretty");
  await page.keyboard.press("Enter");
  await expect(item.getByRole("button", { name: "Take off pretty" })).toBeVisible();
  await expect(item.getByRole("button", { name: /^Open photo-/ })).toHaveCount(9);
  await item.getByRole("button", { name: "Find similar" }).click();
  await expect(item).toBeHidden();
  await expect(page).toHaveURL(/like=/);
});

test("somebody chooses which of two copies stays, and keeps both", async ({ page }) => {
  await openDataset(page, "Animals");
  await page.getByRole("link", { name: "Duplicates" }).click();
  const groups = page.getByRole("listitem").filter({ hasText: "The same file 2 times" });
  const [first, copy] = [0, 1].map((n) =>
    groups
      .first()
      .getByRole("button", { name: /^Keep .*\./ })
      .nth(n),
  );
  await expect(first!).toHaveAttribute("aria-pressed", "true");
  await copy!.click();
  await expect(copy!).toHaveAttribute("aria-pressed", "true");
  await expect(first!).toHaveAttribute("aria-pressed", "false");
  const before = await groups.count();
  await groups.first().getByRole("button", { name: "Keep all" }).click();
  await expect(groups).toHaveCount(before - 1);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(groups).toHaveCount(before);
});

test("somebody who adds files or deletes a photo reads that this needs a server", async ({
  page,
}) => {
  await openDataset(page, "Animals", "List");
  await page.getByRole("gridcell").first().click();
  await page.getByRole("button", { name: "More for this item" }).click();
  await page.getByRole("menuitem", { name: "Delete this item" }).click();
  await page.getByRole("button", { name: "Delete 1 item" }).click();
  await expect(page.getByText(NO_SERVER)).toBeVisible();

  await page.getByRole("button", { name: "Add data" }).click();
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose files" }).click();
  const buffer = Buffer.from("A text");
  await (await choosing).setFiles({ name: "note.txt", mimeType: "text/plain", buffer });
  await expect(page.getByRole("main").getByText(NO_SERVER)).toBeVisible();
});
