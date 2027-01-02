import {
  expect,
  type Project,
  placeOf,
  saved,
  take,
  takeNext,
  test,
  type Workspace,
} from "./world";

test("work goes back with a reason, is corrected, and is accepted", async ({ world }) => {
  const project = await world.sample("news");
  const lena = await world.person("Lena", "annotator", project);
  const jiwoo = await world.person("Jiwoo", "reviewer", project);

  const id = await takeNext(lena.page, project);
  const labels = async () =>
    (await world.owner.api.call<Workspace>("GET", `/tasks/${id}`)).annotations;
  const { annotations, item } = await lena.api.call<Workspace>("GET", `/tasks/${id}`);
  const [firstWord] = (item.content as { text: string }).text.split(" ");
  await lena.page.keyboard.press("1"); // the first class: a person
  await lena.page.mouse.dblclick(...(await placeOf(lena.page, firstWord!)));
  await saved(lena.page);
  await lena.page.getByRole("button", { name: "Submit" }).click();
  await expect(lena.page.getByText("Submitted", { exact: true })).toBeVisible();
  expect(await labels()).toHaveLength(annotations.length + 1);

  await take(jiwoo.page, { id });
  await jiwoo.page.getByRole("button", { name: "Send back" }).click();
  const why = jiwoo.page.getByRole("dialog", { name: "Send back" });
  await why.getByRole("textbox").fill("The first word is not a name.");
  await why.getByRole("button", { name: "Send back" }).click();
  await expect(why).toBeHidden();

  // What came back is the first thing that she gets.
  expect(await takeNext(lena.page, project)).toBe(id);
  await expect(lena.page.getByText("The first word is not a name.")).toBeVisible();
  await lena.page.mouse.click(...(await placeOf(lena.page, firstWord!)));
  await lena.page.keyboard.press("Delete");
  await saved(lena.page);
  await lena.page.getByRole("button", { name: "Submit" }).click();
  await expect(lena.page.getByText("Submitted", { exact: true })).toBeVisible();

  await take(jiwoo.page, { id });
  await jiwoo.page.getByRole("button", { name: "Accept" }).click();
  await expect(jiwoo.page.getByText("Accepted", { exact: true })).toBeVisible();

  expect(await labels()).toHaveLength(annotations.length);
  const history = await world.owner.api.call<{ action: string }[]>("GET", `/tasks/${id}/history`);
  expect(history.map((h) => h.action)).toEqual(["submit", "return", "submit", "accept"]);

  const { page } = world.owner;
  await page.goto("/");
  await page.getByRole("link", { name: "News" }).first().click();
  await expect(page.getByRole("table", { name: "People" })).toContainText("Lena");
});

test("a third person is asked before a reviewer, who sees every vote", async ({ world }) => {
  const { api, page } = world.owner;
  const { id: dataset } = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/datasets`, {
    name: "Comments",
  });
  await api.call("POST", `/datasets/${dataset}/items`, {
    items: [{ key: "one", content: { text: "Who left the door open again?" } }],
  });
  const names =
    "Joy Anger Love Fear Grief Pride Relief Desire Caring Remorse Disgust Sadness Surprise Neutral";
  const options = names.split(" ").map((name) => ({ id: name.toLowerCase(), name }));
  const feelings = { id: "feelings", title: "Which feelings?", type: "multiselect", options };
  const project = await api.call<Project>("POST", `/orgs/${world.orgId}/projects`, {
    name: "Feelings",
    modality: "text",
    dataset_id: dataset,
    label_schema: { questions: [feelings] },
    workflow: { labels_per_item: 2, min_agreement: 0.5, review_percent: 0, gold_percent: 0 },
  });
  await page.goto(`/projects/${project.id}/settings/work`);
  await page.getByRole("combobox", { name: "Who is asked when people disagree" }).click();
  await page.getByRole("option", { name: "Ask 1 more first" }).click();
  await expect(page.getByText("1 more person is asked from now on")).toBeVisible();

  const says = async (name: string, letters: string) => {
    const person = await world.person(name, "annotator", project);
    const id = await takeNext(person.page, project);
    await person.page.keyboard.type(letters); // finds the answer, wherever it is in the list
    await person.page.keyboard.press("Enter");
    await saved(person.page);
    await person.page.keyboard.press("ControlOrMeta+Enter");
    await expect(person.page.getByText("Submitted", { exact: true })).toBeVisible();
    return id;
  };
  const id = await says("Lena", "ang");
  expect(await says("Tom", "fea")).toBe(id);
  const task = () => api.call<Workspace>("GET", `/tasks/${id}`);
  expect((await task()).task.state).toBe("todo");
  expect(await says("Mia", "ang")).toBe(id);
  expect((await task()).task.state).toBe("review");

  const jiwoo = await world.person("Jiwoo", "reviewer", project);
  await take(jiwoo.page, { id });
  const said = jiwoo.page.getByRole("group", { name: "What people said differently" });
  await expect(said.getByRole("button", { name: /^Anger/, pressed: true })).toBeVisible();
  await said.getByRole("button", { name: /^Fear/, pressed: false }).click();
  await expect(said).toContainText("1 settled");
  await jiwoo.page.keyboard.press("ControlOrMeta+z"); // a step back asks again
  await jiwoo.page.keyboard.press("Enter"); // what most of them said
  await expect(said).toContainText("1 settled");
  await saved(jiwoo.page);
  await said.getByRole("button", { name: "Accept" }).click();
  await expect(jiwoo.page.getByText("Accepted", { exact: true })).toBeVisible();
  expect((await task()).annotations.map((a) => a.data)).toEqual([
    expect.objectContaining({ value: ["anger"] }),
  ]);
  const history = await api.call<{ action: string }[]>("GET", `/tasks/${id}/history`);
  expect(history.map((h) => h.action)).toEqual([
    "submit",
    "submit",
    "ask_more",
    "submit",
    "accept",
  ]);
});
