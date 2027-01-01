import { type Api, expect, type Project, type Task, test, type Workspace } from "./world";

/** Answers every photo of a project at once, as the wall of photos does. */
async function answerAll(api: Api, project: Project, species: (n: number) => string) {
  const say = (class_id: string, value: string) => ({
    id: crypto.randomUUID(),
    class_id,
    kind: "answer",
    data: { value },
  });
  const page = await api.call<{ task_id: string }[]>("POST", `/projects/${project.id}/next-page`, {
    limit: 50,
  });
  const ids = page.map((task) => task.task_id).sort();
  const tasks = ids.map((task_id, n) => ({
    task_id,
    upserts: [say("species", species(n)), say("count", "one")],
  }));
  await api.call("POST", `/projects/${project.id}/answers`, { tasks });
  return ids;
}

test("photos that two people see differently are decided as a group", async ({ world }) => {
  const project = await world.sample("animals", {
    labels_per_item: 2,
    review_percent: 0,
    min_agreement: 0.5,
  });
  const lena = await world.person("Lena", "annotator", project);
  const rahul = await world.person("Rahul", "annotator", project);
  const { page } = await world.person("Jiwoo", "reviewer", project);

  // They differ about the first eight and agree about the others.
  const ids = await answerAll(lena.api, project, (n) => (n < 8 ? "goat" : "deer"));
  expect(await answerAll(rahul.api, project, (n) => (n < 8 ? "sheep" : "deer"))).toEqual(ids);
  const list = (states: string[]) =>
    world.owner.api
      .call<{ items: Task[] }>("POST", `/projects/${project.id}/tasks/query`, {
        limit: 100,
        filter: { states, is_gold: false },
      })
      .then(({ items }) => items.map((task) => task.id).sort());
  expect(await list(["review"])).toEqual(ids.slice(0, 8));

  await page.goto(`/projects/${project.id}/tasks`);
  // So few photos open themselves, below a line about what needs somebody.
  await expect(page.getByText(/^\d+ images need somebody to decide/)).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Settle them" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("8 to decide")).toBeVisible();
  // The keys are those of the editor: 8 is the goat and 9 the sheep.
  for (const key of ["9", "9", "8"]) await page.keyboard.press(key);
  // Nothing is lost by leaving: what is decided is there when somebody comes back.
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page.getByText("You have decided 3 and not settled them yet")).toBeVisible();
  await page.goForward();
  await page.reload();
  await expect(sheet.getByText("You had decided 3 of these.")).toBeVisible();
  await expect(sheet.getByText("5 to decide")).toBeVisible();
  for (let left = 5; left > 0; left--) await page.keyboard.press("8");
  await page.keyboard.press("Backspace"); // the last one again
  await expect(sheet.getByText("The last one to decide")).toBeVisible();
  await page.keyboard.press("9");
  await sheet.getByRole("button", { name: "Settle 8" }).click();
  // The next group is there at once, while these are saved.
  await expect(sheet.getByText("A model says something else")).toBeVisible();
  await expect(page.getByText("Settled 8 images")).toBeVisible();

  expect(await list(["done"])).toEqual(ids);
  const answers = await Promise.all(
    ids.slice(0, 8).map(async (id) => {
      const { annotations } = await world.owner.api.call<Workspace>("GET", `/tasks/${id}`);
      return annotations.find((a) => a.class_id === "species")!.data.value;
    }),
  );
  const sides = [...answers].sort().join(" ");
  expect(sides, "five of one animal and three of the other").toMatch(
    /^(goat ){5}(sheep ?){3}$|^(goat ){3}(sheep ?){5}$/,
  );

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Took back the decision about 8 images")).toBeVisible();
  expect(await list(["review"])).toEqual(ids.slice(0, 8));
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  // They need somebody again, and carry the frame that says so.
  await expect(page.getByText(/^\d+ images need somebody to decide/)).toBeVisible();
  const inQuestion = page.getByTitle("Somebody has to decide about this one");
  await expect.poll(() => inQuestion.count()).toBeGreaterThanOrEqual(8);
});

test("the keys go from photo to photo, and lead back to the one that was open", async ({
  world,
}) => {
  await world.sample("animals");
  const { page, api } = world.owner;
  const datasets = await api.call<{ id: string; name: string }[]>(
    "GET",
    `/orgs/${world.orgId}/datasets`,
  );
  await page.goto(`/datasets/${datasets.find((d) => d.name === "Animals")!.id}?view=photos`);
  await expect(page.getByText("24 images", { exact: true })).toBeVisible();
  for (const key of ["ArrowRight", "ArrowRight", "Enter"]) await page.keyboard.press(key);

  const photo = page.getByRole("dialog");
  const name = photo.getByRole("heading").first();
  await expect(photo.getByText("2 of 24")).toBeVisible();
  const second = await name.textContent();
  await page.keyboard.press("ArrowRight");
  await expect(photo.getByText("3 of 24")).toBeVisible();
  await expect(name).not.toHaveText(second!);

  await page.keyboard.press("Escape");
  await expect(photo).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(photo.getByText("3 of 24")).toBeVisible();
});

test("an open photo that is tagged leaves the list when it is closed, and comes back with Undo", async ({
  world,
}) => {
  await world.sample("animals");
  const { page, api } = world.owner;
  const datasets = await api.call<{ id: string; name: string }[]>(
    "GET",
    `/orgs/${world.orgId}/datasets`,
  );
  const { id } = datasets.find((d) => d.name === "Animals")!;
  let preparing = 1; // as while an import goes on
  await page.route("**/items/count", (route) =>
    route.request().postDataJSON().state === "processing"
      ? route.fulfill({ json: { count: preparing } })
      : route.fallback(),
  );
  await page.goto(`/datasets/${id}?view=photos&without=unusable`);
  await expect(page.getByText("24 images match")).toBeVisible();
  await expect(page.getByText("1 item being prepared")).toBeVisible();
  for (const key of ["ArrowRight", "Enter"]) await page.keyboard.press(key);

  const photo = page.getByRole("dialog").first();
  // What is known about the photo comes a moment after its number.
  await expect(photo.getByText("1 of 24")).toBeVisible();
  await photo.getByRole("button", { name: "Add tag" }).waitFor();
  await page.keyboard.press("t");
  const list = page.getByPlaceholder("Find or type a tag");
  await list.fill("unusable");
  await page.keyboard.press("Enter");
  await expect(list).toBeHidden();
  await expect(
    page.getByText("1 item tagged unusable").or(photo.getByText("unusable")).first(),
  ).toBeVisible();
  // When the import ends now, the list still waits, or the next photo would be another one.
  const lists: string[] = [];
  page.on("request", (r) => void (r.url().endsWith("/items/query") && lists.push(r.url())));
  const refreshed = page.waitForResponse("**/index");
  preparing = 0;
  await refreshed;
  expect(lists).toEqual([]);
  await page.keyboard.press("ArrowRight");
  await expect(photo.getByText("2 of 24")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("23 images match")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("24 images match")).toBeVisible();
});

test("recordings of a project play where they are, one at a time", async ({ world }) => {
  const project = await world.sample("voices");
  const { page } = world.owner;
  await page.goto(`/projects/${project.id}/tasks`);
  const [play, pause] = ["Play", "Pause"].map((name) =>
    page.getByRole("button", { name, exact: true }),
  );
  await play!.nth(1).click();
  await expect(pause!).toHaveCount(1);
  await page.keyboard.press("Space");
  await expect(pause!).toHaveCount(0);
  await expect(page.getByText(/^0:0\d \/ 0:\d\d$/)).toBeVisible();

  // Another one is heard instead, and from the place that was clicked.
  const shape = page.getByRole("button", { name: "Play from here" }).first();
  const { width } = (await shape.boundingBox())!;
  await shape.click({ position: { x: width / 2, y: 20 } });
  await expect(pause!).toHaveCount(1);
  await expect(page.getByText(/^0:1\d \/ 0:\d\d$/)).toBeVisible();
});

test("what is chosen among recordings stays chosen from the map of voices to the one of words", async ({
  world,
}) => {
  test.slow(); // small models listen to a minute of speech first
  await world.sample("voices");
  const { page, api } = world.owner;
  const [dataset] = await api.call<{ id: string }[]>("GET", `/orgs/${world.orgId}/datasets`);
  const unread = () =>
    api.call<{ count: number }>("POST", `/datasets/${dataset!.id}/items/count`, {
      state: "processing",
    });
  await expect.poll(async () => (await unread()).count).toBe(0);
  const making = await api.call<{ id: string }>("POST", `/datasets/${dataset!.id}/map`);
  await api.done(making.id);

  await page.goto(`/datasets/${dataset!.id}?view=photos&alike=voice`);
  const ways = page.getByRole("radiogroup", { name: "What makes them alike" });
  const isOn = (name: string) =>
    expect(ways.getByRole("radio", { name, exact: true })).toBeChecked();
  await isOn("Voice");
  // What is said stands on the cards, and two of them are chosen.
  await expect(page.getByText(/^“/)).toHaveCount(4);
  for (const name of ["barber-in-a-hurry.mp3", "fire-at-the-haystack.mp3"])
    await page.getByRole("button", { name: `Choose ${name}` }).click();
  await page.getByRole("radio", { name: "Map" }).click();
  const chosen = page.getByRole("heading", { name: "2 recordings" });
  await expect(chosen).toBeVisible();
  const inAddress = () => new URL(page.url()).searchParams.get("chosen");
  await expect.poll(inAddress).toBeTruthy();
  const onVoices = inAddress();

  await ways.getByRole("radio", { name: "Words" }).click();
  await expect(page).toHaveURL(/alike=words/);
  await expect.poll(inAddress).not.toBe(onVoices);
  await isOn("Words");
  await expect(chosen).toBeVisible();
  // The address leads somebody else to the same two, and the key leads on and back.
  await page.reload();
  await isOn("Words");
  await expect(chosen).toBeVisible();
  for (const way of ["sound", "voice"]) {
    await page.keyboard.press("w");
    await expect(page).toHaveURL(new RegExp(`alike=${way}`));
    await expect(chosen).toBeVisible();
  }
  await page.goBack();
  await expect(page).toHaveURL(/alike=(sound|words)/);
  await expect(chosen).toBeVisible();
});
