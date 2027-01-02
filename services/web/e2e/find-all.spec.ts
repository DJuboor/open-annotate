/** One button finds and follows everything in a video, and one key for each track checks it. */
import type { components } from "../src/api/schema";
import { expect, stored, take, test } from "./world";

type Schemas = components["schemas"];

test("everything in a video is found, followed, and checked with one key each", async ({
  world,
}) => {
  const { page, api } = world.owner;
  const models = await api.call<Schemas["ModelOut"][]>("GET", `/orgs/${world.orgId}/models`);
  test.skip(
    !models.some((m) => m.kind === "built-in"),
    "This server has no model for it. `openannotate-server fetch-models` gets one.",
  );
  test.slow(); // it looks at ten frames of each second
  const project = await world.sample("crossing");
  const [task] = await world.open(project);
  await take(page, task!);
  await page.getByRole("main").getByRole("button", { name: "Find everything" }).click();
  const keep = page.getByRole("button", { name: /^Keep(?! all)/ });
  await expect(keep).toBeVisible({ timeout: 120_000 });
  const suggested = async () =>
    (await stored(world.owner, task!)).filter((t) => t.source === "model" && !t.edited).length;
  await expect.poll(suggested).toBeGreaterThan(3);
  const count = await suggested();

  await page.keyboard.press("Enter");
  await expect.poll(suggested).toBe(count - 1);
  await page.keyboard.press("Backspace");
  await expect.poll(suggested).toBe(count - 2);
  await expect(keep).toBeVisible();

  const tracks = await stored(world.owner, task!);
  expect(tracks).toHaveLength(count - 1);
  const [checked, ...others] = tracks.map((t) => ({ ...t, data: t.data as Schemas["Track"] }));
  expect(checked).toMatchObject({ source: "model", edited: true });
  expect(checked!.data.keyframes.every((k) => k.computed === "followed")).toBe(true);
  expect(others.every((t) => !t.edited)).toBe(true);

  // What is labeled is not suggested again, and what was removed can be found again.
  await page.keyboard.press("Shift+G");
  await expect.poll(suggested).toBe(count - 1);
});
