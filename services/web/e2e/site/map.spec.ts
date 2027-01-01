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

test("somebody finds barking dogs on the map of sounds, and what sounds like one of them", async ({
  page,
}) => {
  await explore(page, "Everyday sounds", "Map");
  await page.getByRole("searchbox", { name: "Describe it" }).fill("barking");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Like “barking”" })).toBeVisible();
  const found = page.getByRole("button", { name: /^sound-/ });
  const best = await found.first().innerText();
  await found.first().click();
  await page.getByRole("button", { name: "Find similar" }).click();
  await expect(page.getByRole("heading", { name: `Like ${best}` })).toBeVisible();
  await expect(found.nth(10)).toBeVisible();
});

test("sentences have a map by voice, by words and by sound, and each finds what is alike", async ({
  page,
}) => {
  await page.goto("demo.html#/datasets");
  await page.getByRole("link", { name: "Sentences read aloud" }).first().click();
  await expect(page).toHaveURL(/#\/datasets\/[0-9a-f-]{36}/);
  const readers = await page.evaluate(async () => {
    const ask = async (path: string, body?: object) => {
      const how = body && { method: "POST", body: JSON.stringify(body) };
      const headers = { "content-type": "application/json" };
      const asked = new Request(`/api/v1${path}`, { ...how, headers });
      return (await window.fetch(asked)).json();
    };
    const dataset = `/datasets/${window.location.hash.split("/")[2]!.split("?")[0]}`;
    const found: Record<string, unknown[]> = {};
    for (const way of ["voice", "words", "sound"]) {
      const { map } = await ask(`${dataset}/map?way=${way}`);
      const [one] = await ask(`${dataset}/map/items`, { map_id: map.id, points: [7] });
      const alike = await ask(`${dataset}/search`, { item_id: one.id, way, limit: 5 });
      const item = await ask(`/items/${one.id}`);
      found[way] = [item, ...alike.map((hit: { item: unknown }) => hit.item)].map(
        (i) => i.metadata.reader,
      );
    }
    return found;
  });
  expect(Object.values(readers).map((of) => of.length)).toEqual([6, 6, 6]);
  expect(new Set(readers.voice).size).toBe(1); // everybody reads eight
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
