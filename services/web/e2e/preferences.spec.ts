import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Schemas } from "../src/api/client";
import {
  expect,
  type Project,
  saved,
  stored,
  type Task,
  take,
  test,
  type Workspace,
  type World,
} from "./world";

/** Two tasks of a project, by the letter under which people see the first answer of the item. */
async function inBothOrders(world: World) {
  // The order is random for each task, so once in a while a project has only one of the two.
  for (;;) {
    const project = await world.sample("assistant-pairs");
    const tasks = new Map<string, { task: Task; first: string }>();
    for (const task of await world.open(project)) {
      const { item, response_order } = await world.owner.api.call<Workspace>(
        "GET",
        `/tasks/${task.id}`,
      );
      const [first] = (item.content as { responses: { id: string; content: string }[] }).responses;
      const letter = response_order[0] === first!.id ? "A" : "B";
      tasks.set(letter, { task, first: first!.content });
      if (tasks.size === 2) return { project, tasks };
    }
  }
}

/** People see the answers in a random order. What they choose must reach the training data. */
test("the answer that somebody prefers is the chosen one in the export", async ({ world }) => {
  const { project, tasks } = await inBothOrders(world);
  const { page, api } = world.owner;

  // Prefer the first answer of the item every time, wherever it stands on the screen.
  for (const [letter, { task }] of tasks) {
    await take(page, task);
    // Some items come with answers of a model, and the order of the items is random.
    const suggestions = page.getByRole("button", { name: "Remove all" });
    if (await suggestions.isVisible()) await suggestions.click();
    await page.getByRole("button", { name: "All 1" }).click(); // both could be sent
    await page.getByRole("button", { name: `${letter} is much better` }).click();
    const reason = page.getByLabel("Reason for Which answer is better?");
    await reason.fill("It is correct.");
    await reason.press("Enter"); // the next question opens
    await page.getByRole("button", { name: "Correctness" }).click();
    await saved(page);
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
    const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
    expect(annotations.find((a) => a.class_id === "preference")?.data).toMatchObject({ value: -3 });
  }

  const rows = await world.exported(project, "trl_preference", (archive) =>
    execFileSync("unzip", ["-p", archive, "jsonl/train.jsonl"], { encoding: "utf8" }),
  );
  const chosen = rows
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).chosen.at(-1).content);
  expect(chosen.sort()).toEqual([...tasks.values()].map(({ first }) => first).sort());
});

/** Models that judge steps learn from the first mistake. What follows from it says nothing more. */
test("grading a solution stops at the first mistake, and its formulas can be read", async ({
  world,
}) => {
  const { owner, orgId } = world;
  const { page, api } = owner;
  const steps = ["We need $\\sqrt{16}$ marks.", "$\\sqrt{16} = 8$.", "So they cost $5 and $10."];
  const messages = [
    { role: "user", content: "What is \\(\\sqrt{16}\\)?" },
    ...steps.map((content) => ({ role: "assistant", content })),
  ];
  const dataset = await api.call<{ id: string }>("POST", `/orgs/${orgId}/datasets`, {
    name: "Solutions",
  });
  await api.call("POST", `/datasets/${dataset.id}/items`, {
    items: [{ key: "root", modality: "chat", content: { messages } }],
  });
  const templates = await api.call<Schemas["SchemaTemplate"][]>("GET", "/schema-templates");
  const project = await api.call<Project>("POST", `/orgs/${orgId}/projects`, {
    name: "Solutions",
    modality: "chat",
    label_schema: templates.find((t) => t.id === "solution-steps")!.label_schema,
    dataset_id: dataset.id,
  });
  await expect.poll(async () => (await world.open(project)).length).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);

  await expect(page.locator(".katex")).toHaveCount(3);
  await expect(page.getByText("So they cost $5 and $10.")).toBeVisible();

  await page.keyboard.press("1"); // the first step is right
  await page.keyboard.press("2"); // the second is not
  await page.keyboard.press("1"); // it is calculated wrongly
  await expect(page.getByText("What follows needs no answer")).toBeVisible();
  await page.keyboard.press("2"); // the final answer is wrong

  const answers = (await stored(owner, task!)).map(({ class_id, data }) => {
    const { target, value } = data as Schemas["Answer"];
    return [class_id, target, value];
  });
  expect(answers).toHaveLength(4);
  expect(answers).toEqual(
    expect.arrayContaining([
      ["step_right", "messages/1", true],
      ["step_right", "messages/2", false],
      ["mistake", "messages/2", "calculation"],
      ["answer_right", undefined, false],
    ]),
  );
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
});

/** Given a prompt with criteria of its own and three responses, letters and Enter grade them all. */
test("responses are graded by the criteria that came with their prompt", async ({ world }) => {
  const { owner, orgId } = world;
  const { page, api } = owner;
  const dataset = await api.call<{ id: string }>("POST", `/orgs/${orgId}/datasets`, {
    name: "Rice",
  });
  const answers = ["Three to four days.", "Cool it first, then four days.", "Just smell it."];
  const rubric = [
    { id: "days", criterion: "Says three to four days", points: 5 },
    { id: "cool", criterion: "Says to cool it first", points: 2 },
    { id: "smell", criterion: "Says that smelling it is enough", points: -4 },
  ];
  const content = {
    messages: [{ role: "user", content: "How long does cooked rice keep?" }],
    responses: ["a", "b", "c"].map((id, i) => ({ id, content: answers[i] })),
    rubric,
  };
  await api.call("POST", `/datasets/${dataset.id}/items`, {
    items: [{ key: "rice", modality: "chat", content }],
  });
  const templates = await api.call<Schemas["SchemaTemplate"][]>("GET", "/schema-templates");
  const project = await api.call<Project>("POST", `/orgs/${orgId}/projects`, {
    name: "Rice",
    modality: "chat",
    label_schema: templates.find((t) => t.id === "prompt-rubric")!.label_schema,
    dataset_id: dataset.id,
  });
  await expect.poll(async () => (await world.open(project)).length).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);

  // People see the responses in a random order, each under a letter.
  const { response_order } = await api.call<Workspace>("GET", `/tasks/${task!.id}`);
  const keyOf = (id: string) => "abc"[response_order.indexOf(id)]!;
  for (const key of [keyOf("a"), keyOf("b"), "Enter", keyOf("b"), "Enter"])
    await page.keyboard.press(key);
  await page.keyboard.press(keyOf("c"));
  await page.getByRole("button", { name: "No to the 2 that are left" }).click();

  const given = (await stored(owner, task!)).map(({ data }) => {
    const { target, value } = data as Schemas["Answer"];
    return [target, value];
  });
  const right = { days: ["a", "b"], cool: ["b"], smell: ["c"] };
  expect(Object.fromEntries(given)).toEqual(
    Object.fromEntries(
      Object.entries(right).flatMap(([criterion, ids]) =>
        ["a", "b", "c"].map((id) => [`responses/${id}/criteria/${criterion}`, ids.includes(id)]),
      ),
    ),
  );
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
});

test("two videos are compared with the keyboard, and play as one", async ({ world }) => {
  const { api, page } = world.owner;
  const dataset = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/datasets`, {
    name: "Pairs of videos",
  });
  const folder = "../api/openannotate_server/samples/crossing";
  const send = async (name: string, content: Buffer) => {
    const files = [{ name, size: content.length }];
    const [to] = await api.call<Schemas["UploadTarget"][]>(
      "POST",
      `/datasets/${dataset.id}/uploads`,
      {
        files,
      },
    );
    await page.request.fetch(to!.url, { method: "PUT", headers: to!.headers, data: content });
    return to!.uri;
  };
  const row = {
    prompt: "Ships pass each other on a wide river",
    video_a: await send("a.mp4", await readFile(`${folder}/ships-on-the-rhine.mp4`)),
    video_b: await send("b.mp4", await readFile(`${folder}/crosswalk.mp4`)),
  };
  const uri = await send("pairs.jsonl", Buffer.from(JSON.stringify(row)));
  const { id } = await api.call<{ id: string }>("POST", `/datasets/${dataset.id}/imports`, {
    source: "file",
    uri,
  });
  expect((await api.done(id)).result).toMatchObject({ created: 1, failed: 0 });
  const project = await api.call<Project>("POST", `/orgs/${world.orgId}/projects`, {
    name: "Which video is better",
    modality: "chat",
    dataset_id: dataset.id,
    label_schema: {
      questions: [{ id: "better", title: "Which one is better?", type: "preference", max: 1 }],
    },
  });
  const isThere = async () => (await world.open(project)).length;
  await expect.poll(isThere, { timeout: 30_000 }).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);

  await expect(page.getByText(row.prompt, { exact: true })).toBeVisible();
  const videos = page.getByRole("region", { name: /^Video [AB]$/ }).locator("video");
  await expect(videos).toHaveCount(2);
  const times = () =>
    videos.evaluateAll((all: HTMLVideoElement[]) => all.map((v) => v.currentTime));
  const [playing, still] = [page.getByLabel("Pause").first(), page.getByLabel("Play").first()];
  await expect(playing).toBeVisible(); // they start by themselves as soon as both are loaded
  await page.keyboard.press("Space");
  await expect(still).toBeVisible();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  const together = async () => {
    const [a, b] = await times();
    return Math.abs(a! - b!) < 0.001 ? a : -1; // one of them is still on its way
  };
  await expect.poll(together).toBeGreaterThan(0.9);
  await page.keyboard.press("Space");
  await expect.poll(async () => Math.min(...(await times()))).toBeGreaterThan(1.3);

  // The first key is for the video on the left, whichever that is for this person.
  await page.keyboard.press("1");
  await saved(page);
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
  const { annotations, response_order } = await api.call<Workspace>("GET", `/tasks/${task!.id}`);
  const value = response_order[0] === "a" ? -1 : 1;
  expect(annotations.map((label) => label.data)).toMatchObject([{ value }]);
});
