/** People whose browser translates the page for them. */
import { expect, placeOf, stored, take, test, type Workspace } from "./world";

test.use({ translated: true });

test("a text is labeled as it was written while the browser translates the page", async ({
  world,
}) => {
  const { owner } = world;
  const { page, api } = owner;
  const project = await world.sample("news");
  const [task] = await world.open(project);
  const { item } = await api.call<Workspace>("GET", `/tasks/${task!.id}`);
  const [word] = (item.content as { text: string }).text.split(" ");
  await take(page, task!);
  await page.getByRole("button", { name: "Remove all" }).click(); // what a model suggested
  const nothing = page.locator("font", { hasText: "Nothing is labeled yet." }).first();
  await expect(nothing).toBeVisible();
  await expect(page.locator("[data-text] font")).toHaveCount(0);

  await page.keyboard.press("1");
  await page.mouse.dblclick(...(await placeOf(page, word!)));
  await expect(nothing).toBeHidden();
  const [label] = await stored(owner, task!);
  expect(label!.data).toMatchObject({ start: 0, end: word!.length });
  await page.keyboard.press("ControlOrMeta+z");
  await expect(nothing).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(nothing).toBeHidden();
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(task!.id));
});
