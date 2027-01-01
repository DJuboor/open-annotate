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
  await page.getByRole("button", { name: "Find and follow everything" }).click();
  const left = page.getByText(/^\d+ suggestions? to check$/);
  await expect(left).toBeVisible({ timeout: 120_000 });
  const count = Number.parseInt((await left.textContent())!, 10);
  expect(count).toBeGreaterThan(3);

  await page.keyboard.press("Enter");
  await expect(left).toHaveText(`${count - 1} suggestions to check`);
  await page.keyboard.press("Backspace");
  await expect(left).toHaveText(`${count - 2} suggestions to check`);
  await expect(page.getByRole("button", { name: /^This is right/ })).toBeVisible();

  const tracks = await stored(world.owner, task!);
  expect(tracks).toHaveLength(count - 1);
  const [right, ...others] = tracks.map((t) => ({ ...t, data: t.data as Schemas["Track"] }));
  expect(right).toMatchObject({ source: "model", edited: true });
  expect(right!.data.keyframes.every((k) => k.computed === "followed")).toBe(true);
  expect(others.every((t) => !t.edited)).toBe(true);

  // What is labeled is not suggested again, and what was removed can be found again.
  await page.keyboard.press("Shift+G");
  await expect(left).toHaveText(`${count - 1} suggestions to check`);
});
