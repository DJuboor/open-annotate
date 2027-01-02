import { expect, type Locator, type Page, test } from "@playwright/test";

/** Goes to a project from the list of all, as its address differs with every recording. */
async function openProject(page: Page, name: string): Promise<void> {
  await page.goto("demo.html#/projects");
  await page.locator("main").getByRole("link", { name }).first().click();
  await expect(page.getByRole("link", { name: "Explore" }).first()).toBeVisible();
}

/** Opens the next task of the project. The demo leaves it to people to read the instructions. */
async function begin(page: Page, link = "Label"): Promise<void> {
  await page.locator("main").getByRole("link", { name: link, exact: true }).first().click();
}

/** The name of the item that is open. */
async function openItem(page: Page): Promise<string> {
  await expect(page).toHaveURL(/#\/tasks\//);
  return page.getByRole("heading", { level: 1 }).innerText();
}

/** What the list of the project says about an item, in the panel beside it. */
async function detailsOf(page: Page, item: string | RegExp): Promise<Locator> {
  await page.getByRole("link", { name: "Explore" }).first().click();
  await page.getByRole("radio", { name: "List" }).click();
  await page.getByText(item).first().click();
  return page.getByRole("dialog");
}

test("somebody labels a photo, changes it again and finds it in the list", async ({ page }) => {
  await openProject(page, "Street and harbor");
  await begin(page);
  const item = await openItem(page);
  await page.getByRole("button", { name: "Remove all" }).click();
  await page.mouse.move(500, 420);
  await page.mouse.down();
  await page.mouse.move(600, 500, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByRole("button", { name: "1 label of Car" })).toBeVisible();
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByRole("heading", { name: "Nothing to label" })).toBeVisible();

  await page.getByRole("link", { name: /^1 task of Street/ }).click();
  await page.locator("main").getByRole("link", { name: item }).click();
  await page.getByRole("button", { name: "Change" }).click();
  await page.getByRole("button", { name: "1 label of Car" }).click();
  await page.getByRole("button", { name: "Car 1" }).click();
  await page.keyboard.press("3");
  await expect(page.getByRole("button", { name: "1 label of Person" })).toBeVisible();
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted").first()).toBeVisible();

  await page.evaluate(() => {
    window.location.hash = "/projects";
  });
  await page.locator("main").getByRole("link", { name: "Street and harbor" }).first().click();
  const details = await detailsOf(page, item);
  await expect(details.getByText("In review")).toBeVisible();
  await expect(details.getByText(/submitted 1 label/)).toBeVisible();
});

test("somebody takes an organ of a model, and follows one that they painted through a scan", async ({
  page,
}) => {
  await openProject(page, "Organs in CT scans");
  await begin(page);
  await openItem(page);
  await expect(page.getByText("5 to check")).toBeVisible();
  await page.getByRole("button", { name: "Check" }).click();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByText("4 to check")).toBeVisible();
  await page.getByRole("button", { name: "Remove all" }).click();

  // The spine, in the middle of the scan.
  await page.keyboard.press("1");
  await page.keyboard.press("m");
  await expect(page.getByRole("button", { name: "Any value" })).toBeVisible();
  const scan = (await page.getByRole("application", { name: /^Picture/ }).boundingBox())!;
  const [x, y] = [scan.x + scan.width / 2, scan.y + scan.height / 2];
  await page.mouse.move(x - 20, y + 60);
  await page.mouse.down();
  await page.mouse.move(x + 20, y + 60, { steps: 5 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Follow" }).click();
  await expect(page.getByText(/^Followed through \d+ slices/)).toBeVisible();
  await page.getByRole("button", { name: "Size and slices" }).click();
  await expect(page.getByRole("definition").filter({ hasText: /^1 of \d+$/ })).toBeVisible();
});

test("what somebody draws in a video follows its object", async ({ page }) => {
  test.slow(); // without a graphics card the model takes its time
  await openProject(page, "Traffic and ships");
  await begin(page);
  // Somebody fast draws before the first picture of the video is there.
  let draw = () => {};
  const drawn = new Promise<void>((resolve) => {
    draw = resolve;
  });
  await page.route(/\.mp4/, async (route) => {
    await drawn;
    await route.continue();
  });
  await openItem(page);
  await expect(page.getByRole("switch", { name: "Follow" })).toBeVisible();
  await page.mouse.move(490, 388); // the rickshaw in the middle
  await page.mouse.down();
  await page.mouse.move(722, 545, { steps: 5 });
  await page.mouse.up();
  draw();
  const following = page.getByRole("button", { name: "Stop", exact: true });
  await expect(following).toBeVisible();
  await expect(following).toBeHidden({ timeout: 120_000 });
  await page.keyboard.press("Shift+ArrowRight");
  await page.getByRole("button", { name: /^Where it is/ }).click();
  await expect(page.getByText(/^Followed from/)).toBeVisible();
});

test("a reviewer sends labels back, takes that back and accepts them", async ({ page }) => {
  await openProject(page, "Assistant answers");
  await page.evaluate(() => {
    window.location.hash += "/label?stage=review";
  });
  const item = await openItem(page);
  await page.getByRole("button", { name: "Send back" }).click();
  const why = page.getByRole("dialog");
  await why.getByRole("textbox").fill("Which answer has the wrong price?");
  await why.getByRole("button", { name: "Send back" }).click();
  await expect(page.getByRole("heading", { name: "Nothing to review" })).toBeVisible();

  await page.getByRole("button", { name: /^Undo: Sent back/ }).click();
  await page.getByRole("button", { name: "Accept" }).click();
  await page.getByRole("link", { name: "Assistant answers", exact: true }).first().click();
  const details = await detailsOf(page, item);
  await expect(details.getByText("Done", { exact: true })).toBeVisible();
  await expect(details.getByText(/accepted it/)).toBeVisible();
  await expect(details.getByText(/sent it back/)).toHaveCount(0);
});

test("a reviewer decides one after the other what people said differently", async ({ page }) => {
  await openProject(page, "Street and harbor");
  await page.evaluate(() => {
    window.location.hash += "/label?stage=review";
  });
  const item = await openItem(page);
  const bar = page.getByRole("group", { name: "What people said differently" });
  const at = bar.getByRole("button", { name: /^\d+\/\d+$/ });
  const settled = bar.getByText(/^\d+ settled$/);
  for (let now = await at.innerText(); now; ) {
    await page.keyboard.press("1"); // what most of them said, and the next one comes
    await expect(at.filter({ hasText: now })).toHaveCount(0);
    now = (await settled.isVisible()) ? "" : await at.innerText();
  }
  await bar.getByRole("button", { name: "Accept" }).click();
  await page.getByRole("link", { name: "Street and harbor", exact: true }).first().click();
  const details = await detailsOf(page, item);
  await expect(details.getByText(/accepted it/)).toBeVisible();
});

test("a review leads to the words in question, also on a small screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openProject(page, "News");
  await page.evaluate(() => {
    window.location.hash += "/label?stage=review";
  });
  const bar = page.getByRole("group", { name: "What people said differently" });
  await expect(bar.getByText(/^“.+”$/)).toBeVisible();
  const [start] = await page.locator("[data-handle=start]").all(); // of the words that are chosen
  await expect(start!).toBeInViewport();
  const { y } = (await start!.boundingBox())!;
  expect(y).toBeLessThan((await bar.boundingBox())!.y);
});

test("the buttons below a recording keep clear of each other at every width", async ({ page }) => {
  await openProject(page, "Birds in a forest");
  await begin(page);
  await openItem(page);
  const boxOf = async (found: Locator) => (await found.boundingBox())!;
  for (const width of [1280, 1024, 800]) {
    await page.setViewportSize({ width, height: 800 });
    const speed = await boxOf(page.getByRole("button", { name: /^Speed/ }));
    const left = await boxOf(page.getByText("5 to check", { exact: true }));
    const check = await boxOf(page.getByRole("button", { name: /^Check/ }));
    const zoom = await boxOf(page.getByRole("button", { name: "Whole recording" }));
    const isBeside = speed.x + speed.width <= left.x && check.x + check.width <= zoom.x;
    expect(isBeside || check.y + check.height <= zoom.y, `${width} pixels`).toBe(true);
  }
});

test("somebody answers for a page of photos and takes all of it back", async ({ page }) => {
  await openProject(page, "Aerial photos");
  await page.locator("main").getByRole("link", { name: "Many at once" }).click();
  await expect(page.getByText(/^0 of \d+ answered/)).toBeVisible();
  await page.keyboard.press("Shift+A");
  await expect(page.getByText(/^[1-9]\d* of \d+ answered/)).toBeVisible();
  await page.getByRole("button", { name: /^Submit/ }).click();
  await page.getByRole("button", { name: /^Undo: Submitted \d+ items/ }).click();
  await expect(page.getByText(/^[1-9]\d* of \d+ answered/)).toBeVisible();
});

test("somebody chooses the channels of ECGs for everybody, and finds them in the next one", async ({
  page,
}) => {
  await openProject(page, "Heartbeats");
  await begin(page);
  const item = await openItem(page);
  const channels = page.getByRole("application", { name: /^Channels/ });
  await expect(channels.getByText("V1")).toBeVisible();
  await page.getByRole("button", { name: "2 channels" }).click();
  await page.getByRole("button", { name: "For everybody" }).click();
  const all = page.getByRole("region", { name: "Channels for everybody" });
  await all.getByRole("button", { name: /^Every channel as it is/ }).click();
  await all.getByRole("button", { name: /^V1/ }).click();
  await all.getByRole("button", { name: "Remove this channel" }).click();
  await all.getByRole("button", { name: "Save for everybody" }).click();
  await expect(channels.getByText("V1")).toBeHidden();

  await page.getByRole("button", { name: "Submit" }).click();
  await page.getByRole("link", { name: /tasks? of Heartbeats/ }).click();
  const other = await detailsOf(page, new RegExp(`^ecg-(?!${item.match(/\d+/)})`));
  await other.getByRole("link", { name: /^(Review|Open)$/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: item })).toBeHidden();
  await expect(channels.getByText("MLII")).toBeVisible();
  await expect(channels.getByText("V1")).toBeHidden();
});

test("somebody holds a whole conversation with the messages that wait for them", async ({
  page,
}) => {
  await openProject(page, "Talk with the new assistant");
  await begin(page, "Talk");
  const field = page.getByRole("textbox", { name: "Your message" });
  await expect(field).toHaveValue(/^On Thursday/);
  // Nobody can answer other words, and the page says so before they are sent.
  await field.fill("What is the weather like?");
  await expect(page.getByText(/^No model is behind this demo/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Put it back" }).click();
  for (const next of [/^I get nervous/, /^And what if/, ""]) {
    await field.press("Enter");
    const better = page.getByRole("group", { name: "Which answer is better?" });
    await better.getByRole("button", { name: "B is better", exact: true }).click();
    await expect(field).toHaveValue(next);
  }
  await expect(page.getByText(/^The demo has no answer to another message/)).toBeVisible();
  const helped = page.getByRole("group", { name: "Did you get the help you wanted?" });
  await helped.getByRole("button", { name: "Yes" }).click();
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
});
