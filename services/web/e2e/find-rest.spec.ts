/** One thing is marked, and a model in the browser finds all others like it. */

import { WORK_URL } from "../playwright.config";
import type { components } from "../src/api/schema";
import { type Box, drag, expect, pictureOn, stored, take, test } from "./world";

type Schemas = components["schemas"];

// The usual headless Chromium cannot reach the graphics card, which this model needs. Browsers give
// it to pages that came over HTTPS, and this one takes ours for one.
const args = ["--use-angle=metal", `--unsafely-treat-insecure-origin-as-secure=${WORK_URL}`];
test.use({ channel: "chromium", launchOptions: { args } });
test.skip(({ browserName }) => browserName !== "chromium", "Needs WebGPU");

const CARS = [
  [970, 79, 79, 62],
  [559, 213, 93, 63],
  [662, 224, 93, 58],
  [1068, 1, 70, 48],
  [830, 321, 86, 57],
  [290, 390, 100, 67],
  [41, 687, 127, 68],
] as const;

test("one click after the first car marks the others on a motorway", async ({ world }) => {
  const { page, api } = world.owner;
  const models = await api.call<Schemas["BrowserModel"][]>("GET", "/browser-models");
  test.skip(
    !models.some((m) => m.config.task === "find"),
    "This server has no model for it. `openannotate-server fetch-models` gets one.",
  );
  test.slow(); // the model is large, and starts for the first time
  const project = await world.sample("street");
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  await take(page, task);
  const canRun = await page.evaluate(async () => {
    const { gpu } = navigator as unknown as {
      gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> };
    };
    return !!(await gpu?.requestAdapter())?.features.has("shader-f16");
  });
  test.skip(!canRun, "Needs a graphics card");

  await page.keyboard.press("1");
  const at = await pictureOn(page);
  await drag(page, at([106, 399]), at([212, 474]));
  await page.getByRole("button", { name: "Find the rest" }).click();
  const card = page.getByRole("group", { name: "Find the rest" });
  await card.getByRole("button", { name: /^Keep [1-9]/ }).click({ timeout: 120_000 });
  await expect(card).toBeHidden();

  const found = (await stored(world.owner, task)).slice(1);
  expect(found.every((l) => l.class_id === "car" && l.source === "model")).toBe(true);
  const boxes = found.map((l) => l.data as Box);
  const marked = CARS.filter(([x, y, w, h]) =>
    boxes.some((b) => {
      const width = Math.min(x + w, b.x + b.w) - Math.max(x, b.x);
      const height = Math.min(y + h, b.y + b.h) - Math.max(y, b.y);
      const both = Math.max(0, width) * Math.max(0, height);
      return both > 0.5 * (w * h + b.w * b.h - both);
    }),
  );
  expect(marked.length).toBeGreaterThanOrEqual(5);
  expect(found.length).toBeLessThanOrEqual(marked.length + 4); // two more cars are in the distance
});
