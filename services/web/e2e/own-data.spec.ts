import { expect, ready, test, type Workspace } from "./world";

const TABLE = `ticket,comment,channel
T-1,"The lamp arrived broken, and nobody answers.",mail
T-2,"Works well, and it was cheap.",app
T-3,Where can I change my address?,mail
`;

test("a table becomes a project, and an answer is corrected after it was submitted", async ({
  world,
}) => {
  const { page, api } = world.owner;
  const press = (name: string | RegExp) => page.getByRole("button", { name, exact: true }).click();

  await page.goto("/projects/new");
  const chooser = page.waitForEvent("filechooser");
  await press("Choose files");
  const file = { name: "tickets.csv", mimeType: "text/csv", buffer: Buffer.from(TABLE) };
  await (await chooser).setFiles(file);
  await page.getByRole("combobox", { name: "What ticket becomes" }).click();
  await page.getByRole("option", { name: "Name of the item" }).click();
  await press("Import 3 items");
  // Words that match nothing do not take away the dialog in which somebody types them.
  await press("Only a part");
  const part = page.getByRole("dialog");
  await part.getByPlaceholder("Search names and text").pressSequentially("T-9");
  await expect(part.getByText("0 match")).toBeVisible();
  await part.getByRole("button", { name: "Take all" }).click();
  await part.getByRole("button", { name: "Take 3 texts" }).click();
  await press("Continue");
  await page.getByRole("radio", { name: /Sentiment and topic/ }).click();
  await press("Continue");
  await press("Create project");
  await page.getByRole("link", { name: "Label", exact: true }).click();
  await page.waitForURL(/\/tasks\//);
  await ready(page);

  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const { item } = await api.call<Workspace>("GET", `/tasks/${id}`);
  expect(item).toMatchObject({ key: "T-1", metadata: { channel: "mail" } });
  await press(/Positive$/);
  await press(/Delivery$/);
  await press("Submit");
  await expect(page).not.toHaveURL(new RegExp(id));

  await press("Go back to the one before");
  await expect(page).toHaveURL(new RegExp(id));
  await press("Change it again");
  await press(/Negative$/);
  await press("Submit");
  await expect(page).not.toHaveURL(new RegExp(id));
  const { annotations } = await api.call<Workspace>("GET", `/tasks/${id}`);
  const answers = Object.fromEntries(
    annotations.map((a) => [a.class_id, a.kind === "answer" && a.data.value]),
  );
  expect(answers).toEqual({ sentiment: "negative", topics: ["delivery"] });
});

test("more data is added from the overview of a project, with the mouse", async ({ world }) => {
  const { page } = world.owner;
  await page.goto(`/projects/${(await world.sample("news")).id}`);
  await page.getByRole("button", { name: "Add data" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
