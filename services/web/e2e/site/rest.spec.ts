import { expect, type Page, test } from "@playwright/test";

/** What people read when they try what needs a server. */
const refusal = (page: Page) => page.getByText("No server is behind this demo").first();

async function openProject(page: Page, name: string, tab: string): Promise<void> {
  await page.goto("demo.html#/projects");
  await page.getByRole("link", { name }).first().click();
  await page.getByRole("link", { name: tab, exact: true }).click();
}

test("somebody sees what two people and a model mix up, with the photos behind it", async ({
  page,
}) => {
  await openProject(page, "Aerial photos", "Quality");
  await page.getByRole("link", { name: "People", exact: true }).click();
  await page
    .getByRole("table", { name: "People" })
    .getByRole("button", { name: "Lena Fischer", exact: true })
    .click();
  const person = page.getByRole("dialog");
  await person.getByRole("radio", { name: "Other people" }).click();
  await person.getByRole("listitem").getByRole("button").first().click();
  await expect(person.getByRole("button", { name: "All differences" })).toBeVisible();
  await expect(person.getByRole("img").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Model", exact: true }).click();
  await page
    .getByRole("button", { name: /the model says/ })
    .first()
    .click();
  await expect(page.getByRole("dialog").getByRole("link").first()).toBeVisible();
});

test("somebody checks what a model found, object by object, and takes it back", async ({
  page,
}) => {
  await openProject(page, "Wildlife cameras", "Check objects");
  await expect(page.getByRole("group", { name: "Objects" }).getByRole("img").first()).toBeVisible();
  const open = page.locator("button[aria-current]").filter({ hasText: "Wildebeest" });
  const left = async () => Number(/\d+$/.exec(await open.innerText())?.[0]);
  const before = await left();
  expect(before).toBeGreaterThan(50);
  await page.keyboard.press("w");
  await expect.poll(left).toBe(before - 1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(left).toBe(before);
});

test("somebody sees what a model finds for each class, and that other words need a server", async ({
  page,
}) => {
  await openProject(page, "Street and harbor", "Models");
  await page.getByRole("link", { name: "Words and limits" }).click();
  const asked = page.getByRole("progressbar", { name: "How many pictures were asked" });
  await expect(asked).toHaveAttribute("aria-valuenow", "10");
  await page.getByRole("textbox", { name: "Another wording for “Car”" }).fill("taxi");
  await page.keyboard.press("Enter");
  await expect(refusal(page)).toBeVisible();
});

test("somebody reads the hours of one person in one project, and filters the log", async ({
  page,
}) => {
  await page.goto("demo.html#/reports?period=month");
  await page.getByRole("button", { name: /Lena Fischer/ }).click();
  await expect(page.getByText("Aerial photos").first()).toBeVisible();
  await page
    .getByRole("button", { name: /Aerial photos/ })
    .first()
    .click();
  await expect(page.getByText("Chloé Marchand")).toHaveCount(0);
  await page.goto("demo.html#/settings/audit?action=project.created");
  await expect(page.getByText(/created the project/).first()).toBeVisible();
  await expect(page.getByText(/signed in/)).toHaveCount(0);
  await page.getByRole("button", { name: "Download" }).click();
  await page.getByRole("menuitem", { name: /CSV/ }).click();
  await expect(refusal(page)).toBeVisible();
  await expect(page).toHaveURL(/settings\/audit/);
});

test("somebody sees how an export begins and how it is split, and that making it needs a server", async ({
  page,
}) => {
  await openProject(page, "Street and harbor", "Export");
  const result = page.getByRole("region", { name: "What you will get" });
  await expect(result.getByRole("heading", { name: "How it begins" })).toBeVisible();
  await page.getByText("YOLO", { exact: true }).click();
  await expect(result.getByRole("combobox", { name: "File to show" })).toContainText(".txt");
  await page.getByText("80 / 10 / 10").click();
  await expect(page.getByText(/^\d+ images?, \d+%$/).first()).toBeVisible();
  await result.getByRole("button", { name: /^Export/ }).click();
  await expect(refusal(page)).toBeVisible();
});

test("somebody who saves something reads why that is not possible, and keeps what they typed", async ({
  page,
}) => {
  await page.goto("demo.html#/settings/general");
  const name = page.getByRole("textbox", { name: "Name" });
  await name.fill("Harbor watch");
  await name.press("Enter");
  await expect(refusal(page)).toBeVisible();
  await expect(name).toHaveValue("Harbor watch");
});
