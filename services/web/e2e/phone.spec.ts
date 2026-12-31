/** Labeling with fingers, on the screen of a phone. */
import {
  type Box,
  expect,
  expectClose,
  type Page,
  type Point,
  pictureOn,
  stored,
  take,
  test,
} from "./world";

/** Moves one or two fingers at once, each from one point of the screen to another. */
async function swipe(page: Page, ...fingers: [from: Point, to: Point][]): Promise<void> {
  const engine = page.context().browser()!.browserType().name();
  test.skip(engine !== "chromium", "Only Chromium lets a test touch the screen");
  const screen = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", part?: number) =>
    screen.send("Input.dispatchTouchEvent", {
      type,
      touchPoints:
        part === undefined
          ? []
          : fingers.map(([from, to], id) => ({
              id,
              x: from[0] + (to[0] - from[0]) * part,
              y: from[1] + (to[1] - from[1]) * part,
            })),
    });
  await touch("touchStart", 0);
  for (let i = 1; i <= 10; i++) await touch("touchMove", i / 10);
  await touch("touchEnd");
}

test("one finger draws a box and pulls at its corner, and two only move the view", async ({
  world,
}) => {
  const project = await world.sample("street");
  const phone = await world.phone();
  const { page } = phone;
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  await take(page, task);
  await page.getByRole("button", { name: "Box", exact: true }).click();

  let at = await pictureOn(page);
  const width = at([1, 0])[0] - at([0, 0])[0];
  await swipe(page, [at([300, 300]), at([200, 300])], [at([600, 300]), at([800, 300])]);
  at = await pictureOn(page);
  expect(at([1, 0])[0] - at([0, 0])[0]).toBeGreaterThan(width * 1.5);
  expect(await stored(phone, task)).toEqual([]);

  await page.getByRole("button", { name: "Show the whole picture" }).click();
  at = await pictureOn(page);
  await swipe(page, [at([300, 200]), at([600, 500])]);
  const [drawn] = await stored(phone, task);
  expect(drawn).toMatchObject({ kind: "bbox", source: "human" });
  // One pixel of this screen is three of the photo.
  expectClose(drawn!.data as Box, { x: 300, y: 200, w: 300, h: 300 }, 6);
  await swipe(page, [at([600, 500]), at([700, 450])]);
  const [pulled, ...others] = await stored(phone, task);
  expect(others).toEqual([]);
  expect(pulled!.id).toBe(drawn!.id);
  expectClose(pulled!.data as Box, { x: 300, y: 200, w: 400, h: 250 }, 10);
});

test("a sweep over photos gives all of them the answer in hand, and is undone as one", async ({
  world,
}) => {
  const project = await world.sample("animals");
  const { page } = await world.phone();
  await page.goto(`/projects/${project.id}/grid`);
  const photos = page.getByRole("group", { name: "Items" }).locator("img");
  await expect(photos.nth(2)).toBeVisible();
  const middle = async (i: number): Promise<Point> => {
    const { x, y, width, height } = (await photos.nth(i).boundingBox())!;
    return [x + width / 2, y + height / 2];
  };
  const answers = () =>
    page.locator("[data-tile]").evaluateAll((all) => all.map((t) => t.textContent));

  const before = await answers();
  await page.getByRole("button", { name: "Bison" }).click();
  await swipe(page, [await middle(0), await middle(2)]);
  await expect
    .poll(answers)
    .toEqual(before.map((text, i) => (i < 3 ? expect.stringMatching(/^Bison/) : text)));
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(answers).toEqual(before);
});

test("the last line of a long page stays clear of the bar at the lower edge", async ({ world }) => {
  const project = await world.sample("street");
  const { page } = await world.phone();
  await page.goto(`/projects/${project.id}/export`);
  const last = page.getByText("Do this from code");
  await expect(last).toBeVisible();
  await page.locator("main").evaluate((main) => main.scrollTo(0, main.scrollHeight));
  const { y, height } = (await last.boundingBox())!;
  const bar = (await page.getByRole("navigation", { name: "Main" }).boundingBox())!;
  expect(bar.y - y - height).toBeGreaterThan(40);
});
