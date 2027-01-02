import type { Schemas } from "../src/api/client";
import { expect, type Project, ready, test } from "./world";

const PARCELS = ["parcel", "driver", "van", "courier", "package", "doorstep"];
const BILLS = ["invoice", "refund", "bank", "credit card", "payment", "receipt"];

/** Mails that anybody can tell apart, half of them about a delivery and half about money. */
const MAILS = Array.from({ length: 160 }, (_, n) => {
  const word = (n % 2 ? BILLS : PARCELS)[(n >> 1) % 6];
  const other = (n % 2 ? BILLS : PARCELS)[(n >> 2) % 6];
  return {
    key: `mail-${n}`,
    content: { text: `Hello, I have a question about the ${word} and the ${other}. Case ${n}.` },
  };
});
const topicOf = (key: string) => (Number(key.split("-")[1]) % 2 ? "money" : "delivery");

test("a project learns from answers, and Enter says that the one it proposes is right", async ({
  world,
}) => {
  test.slow(); // it waits a little before it learns, so that it learns from many at once
  const { page, api } = world.owner;
  const dataset = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/datasets`, {
    name: "Mails",
  });
  await api.call("POST", `/datasets/${dataset.id}/items`, { items: MAILS });
  // It can only propose answers for mails that a model has read, which making their map does.
  const map = await api.call<Schemas["JobOut"]>("POST", `/datasets/${dataset.id}/map`);
  await api.done(map.id);
  const made = await api.call<Project>("POST", `/orgs/${world.orgId}/projects`, {
    name: "Topics",
    modality: "text",
    dataset_id: dataset.id,
    label_schema: {
      questions: [
        {
          id: "topic",
          title: "What is it about?",
          type: "select",
          required: true,
          options: [
            { id: "delivery", name: "Delivery" },
            { id: "money", name: "Money" },
          ],
        },
      ],
    },
  });
  const project = await api.call<Project>("PATCH", `/projects/${made.id}`, {
    workflow: { ...made.workflow, review_percent: 0, gold_percent: 0 },
  });

  await expect.poll(async () => (await world.open(project)).length).toBe(100); // a page of them

  const lena = await world.person("Lena", "annotator", project);
  for (let n = 0; n < 3; n++) {
    const taken = await lena.api.call<{ task_id: string; item_key: string }[]>(
      "POST",
      `/projects/${project.id}/next-page`,
      { limit: 30 },
    );
    await lena.api.call("POST", `/projects/${project.id}/answers`, {
      tasks: taken.map(({ task_id, item_key }) => {
        const data = { value: topicOf(item_key) };
        const answer = { id: crypto.randomUUID(), class_id: "topic", kind: "answer", data };
        return { task_id, upserts: [answer] };
      }),
    });
  }

  await page.goto(`/projects/${project.id}/models`);
  const learned = page.getByRole("region", { name: "What this project learned" });
  await expect(learned.getByText(/of the last \d+ answers it had not seen/)).toBeVisible({
    timeout: 60_000,
  });
  await learned.getByRole("button", { name: "Let it help" }).click();
  await expect(learned.getByRole("switch", { name: "Propose the answer" })).toBeChecked();
  await world.settled();

  // Some items stay without its answer, to see how good it is.
  await lena.page.goto(`/projects/${project.id}/label`);
  await ready(lena.page);
  const proposed = lena.page.getByLabel("Suggested", { exact: true });
  for (let n = 0; n < 20 && !(await proposed.isVisible()); n++) {
    const before = lena.page.url();
    await lena.page.keyboard.press("1");
    await lena.page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(() => lena.page.url()).not.toBe(before);
    await expect(lena.page.locator("[data-text]")).toBeVisible();
  }
  await expect(proposed).toBeVisible();
  const id = new URL(lena.page.url()).pathname.split("/").at(-1);
  await lena.page.keyboard.press("Enter");
  await expect.poll(() => lena.page.url()).not.toContain(id);
  const { task, annotations } = await api.call<{
    task: { state: string };
    item: { key: string };
    annotations: { data: { value: string }; source: string; edited: boolean }[];
  }>("GET", `/tasks/${id}`);
  expect(task.state).toBe("done");
  expect(annotations).toMatchObject([{ source: "model", edited: true }]);
});
