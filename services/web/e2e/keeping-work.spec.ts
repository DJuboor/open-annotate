import { expect, placeOf, saved, take, test, type Workspace } from "./world";

test("labels made without a connection are kept, also when the tab closes", async ({ world }) => {
  const project = await world.sample("news");
  const [task] = await world.open(project);
  const { page, api } = world.owner;
  const labels = async () => (await api.call<Workspace>("GET", `/tasks/${task!.id}`)).annotations;

  await take(page, task!);
  const { annotations, item } = await api.call<Workspace>("GET", `/tasks/${task!.id}`);
  const before = annotations.length;
  const [firstWord] = (item.content as { text: string }).text.split(" ");
  await page.route("**/api/v1/tasks/*/annotations", (route) => route.abort("internetdisconnected"));
  await page.keyboard.press("1");
  await page.mouse.dblclick(...(await placeOf(page, firstWord!)));
  await expect(page.locator("[data-save]")).not.toHaveAttribute("data-save", "saved");
  expect(await labels()).toHaveLength(before);
  await page.close();

  const again = await page.context().newPage();
  await again.goto(`/tasks/${task!.id}`);
  await saved(again);
  await expect.poll(async () => (await labels()).length).toBe(before + 1);
});
