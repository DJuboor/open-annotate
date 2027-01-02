/** Labeling with fingers, on the screen of a phone. */
import { randomUUID } from "node:crypto";
import {
  type Box,
  expect,
  expectClose,
  type Page,
  type Point,
  pictureOn,
  saved,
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

  await page.getByRole("button", { name: "Whole picture" }).click();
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

/** Given two answers to judge, the sheet shows one question at a time, without being pulled up. */
test("an answer brings the next question of a chat to the thumb", async ({ world }) => {
  const project = await world.sample("assistant-pairs");
  const { page } = await world.phone();
  await take(page, (await world.open(project))[0]!);
  const remove = page.getByRole("button", { name: "Remove all" });
  if (await remove.isVisible()) {
    await remove.click(); // some items come with answers of a model
    await saved(page);
    await page.reload();
  }
  const first = page.getByText("Would you send this answer?", { exact: true });
  const second = page.getByText("Which answer is better?");
  await expect(first).toBeInViewport();
  await expect(second).not.toBeInViewport();
  for (const i of [0, 1]) await page.getByRole("button", { name: "Yes" }).nth(i).click();
  await expect(second).toBeInViewport();
  await expect(first).not.toBeInViewport();
});

/** Given a photo of which two people say different animals, both are in reach of the thumb. */
test("a review on a phone shows what people said, and one tap decides", async ({ world }) => {
  const project = await world.sample("animals", { labels_per_item: 2 });
  const [task] = await world.open(project);
  const answer = (class_id: string, value: string) => ({
    ...{ id: randomUUID(), class_id, kind: "answer", data: { value } },
  });
  for (const [name, species] of Object.entries({ Lena: "bison", Tom: "goat" })) {
    const { api } = await world.person(name, "reviewer", project);
    await api.call("POST", `/tasks/${task!.id}/claim`, {});
    const upserts = [answer("species", species), answer("count", "one")];
    await api.call("POST", `/tasks/${task!.id}/submit`, { base_version: 0, upserts });
  }
  const { page } = await world.phone();
  await take(page, task!);
  const bar = page.getByRole("group", { name: "What people said differently" });
  for (const name of [/^Bison/, /^Goat/])
    await expect(bar.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
  const accept = page.getByRole("button", { name: /^Accept/ }); // below the bar, and only there
  await expect(accept).toContainText("1 left to decide");
  await bar.getByRole("button", { name: /^Goat/ }).tap();
  await expect(bar).toContainText("1 settled");
  await accept.tap();
  await expect(page.getByText("Accepted", { exact: true })).toBeVisible();

  // Whoever opens it later reads the number once, and it leads to the question.
  await page.goto(`/tasks/${task!.id}`);
  await expect(page.getByText("1 difference")).toHaveCount(1);
  await expect(bar).toBeHidden();
  await page.getByRole("button", { name: "1 difference" }).tap();
  await expect(bar.getByRole("button", { name: /^Goat/ })).toBeVisible();
});

test("the last line of a long page stays clear of the bar at the lower edge", async ({ world }) => {
  const project = await world.sample("street");
  const { page } = await world.phone();
  await page.goto(`/projects/${project.id}/export`);
  const last = page.getByText("From code");
  await expect(last).toBeVisible();
  await page.locator("main").evaluate((main) => main.scrollTo(0, main.scrollHeight));
  const { y, height } = (await last.boundingBox())!;
  const bar = (await page.getByRole("navigation", { name: "Main" }).boundingBox())!;
  expect(bar.y - y - height).toBeGreaterThan(40);
});
