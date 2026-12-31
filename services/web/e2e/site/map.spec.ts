import { expect, type Page, test } from "@playwright/test";

/** Opens the tasks of a project as a map or as a list. */
async function explore(page: Page, project: string, view: "Map" | "List") {
  await page.goto("demo.html#/projects");
  await page.getByRole("link", { name: project }).first().click();
  await page.getByRole("link", { name: "Explore", exact: true }).first().click();
  await page.getByRole("radio", { name: view }).click();
}

/** Draws a circle on the map. */
async function drawAround(page: Page, x: number, y: number, radius: number) {
  await expect(page.getByRole("button", { name: /^Settle/ }).first()).toBeVisible();
  await page.getByRole("button", { name: "Draw around items" }).click();
  await page.mouse.move(x + radius, y);
  await page.mouse.down();
  for (let turn = 1; turn <= 24; turn++) {
    const angle = (turn / 24) * 2 * Math.PI;
    await page.mouse.move(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
  }
  await page.mouse.up();
}

test("somebody outlines photos on the map, moves the border and gives them one answer", async ({
  page,
}) => {
  await explore(page, "Aerial photos", "Map");
  await drawAround(page, 890, 495, 90);
  await page.getByRole("button", { name: "Give them one answer" }).click();
  await page
    .getByRole("button", { name: /\d %|\d%/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Check the border of the area first" }).click();
  const cards = page.getByRole("button", { name: /^photo-.*: / });
  await expect(cards).toHaveCount(12);
  await cards.first().click();
  await expect(cards.first()).toHaveAccessibleName(/something else/);
  await page.getByRole("button", { name: "Move the border" }).click();
  await expect(page.getByRole("button", { name: "All of these fit" })).toBeEnabled();
  await page.getByRole("button", { name: /^(Label|Correct) \d/ }).click();
  await expect(page.getByText(/^(Labeled|Corrected) \d+ image/)).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

  test("the likely answers for an area are in sight at once", async ({ page }) => {
    await explore(page, "Aerial photos", "Map");
    await drawAround(page, 282, 262, 32);
    await page.getByRole("button", { name: "Give them one answer" }).click();
    const likely = page.getByRole("button", { name: /\d %|\d%/ }).first();
    const isInSight = () =>
      likely.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
    await expect.poll(isInSight).toBe(true);
  });
});

test("somebody settles one group after the other until nothing is left", async ({ page }) => {
  await explore(page, "Aerial photos", "Map");
  await page
    .getByRole("button", { name: /^Settle/ })
    .first()
    .click();
  const sheet = page.getByRole("dialog");
  const save = sheet.getByRole("button", { name: /^(Settle|Skip) \d/ });
  const right = sheet.getByRole("button", { name: /^(Right as it is|Leave out)/, pressed: false });
  const end = page.getByText("Everything that people labeled differently is decided.");
  await expect(sheet).toBeVisible();
  while (!(await end.isVisible())) {
    const title = await sheet.getByRole("heading").first().innerText();
    // A key decides one after the other, until all of the group are.
    await expect(async () => {
      if (await right.count()) await right.first().click();
      else await page.keyboard.press("1");
      await expect(save).toHaveText(/^(Settle|Skip) \d+$/, { timeout: 50 });
      expect(await right.count()).toBe(0);
    }).toPass({ intervals: [20] });
    await save.click();
    await expect(sheet.getByRole("heading", { name: title, exact: true })).toHaveCount(0);
    await expect(sheet.getByRole("heading").or(end).first()).toBeVisible();
  }
});

test("somebody skips tasks and opens them again, and reads why removing them needs a server", async ({
  page,
}) => {
  await explore(page, "Aerial photos", "List");
  const choose = async (action: RegExp) => {
    for (const n of [1, 2]) await page.getByRole("checkbox").nth(n).click();
    await page.getByRole("button", { name: "More" }).last().click();
    await page.getByRole("menuitem", { name: action }).click();
  };
  const row = page.getByRole("row").nth(1);
  await expect(row).toContainText("To label");
  await choose(/^Skip 2/);
  await page.getByLabel("Reason").fill("Too dark");
  await page.getByRole("button", { name: "Skip 2 tasks" }).click();
  await expect(row).toContainText("Skipped");
  await choose(/^Open 2 again/);
  await page.getByRole("button", { name: "Open again" }).click();
  await expect(row).toContainText("To label");
  await choose(/^Remove 2/);
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText(/^No server is behind this demo/)).toHaveCount(1);
  await expect(row).toContainText("To label");
});
