import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Schemas } from "../src/api/client";
import { expect, type Project, ready, take, test } from "./world";

const SHIP = { x: 40, y: 30, w: 120, h: 80 };

interface Asked {
  id: string;
  name: string;
  classes: { id: string; name: string }[];
  examples: { checking: boolean }[];
}

/** A model server that needs a moment to train, and whose models find the one ship. */
async function modelServer() {
  let asked: Asked | undefined;
  let looks = 0;
  const detects = { task: "detect", modalities: ["image"], kinds: ["bbox"] };
  const score = { found: 1, right: 1, min_confidence: 0.4, ap50: 0.9, ap: 0.6, classes: [] };
  const answer = (path: string, body: string) => {
    if (path === "/capabilities") {
      const { id, name, classes } = asked ?? {};
      const mine = id ? [{ ...detects, model: name, id, classes }] : [];
      return { capabilities: [{ ...detects, model: "general" }, ...mine], trains: true };
    }
    if (path === "/train") asked = JSON.parse(body);
    if (path.startsWith("/train")) {
      looks++;
      const state = looks < 3 ? "fetching" : looks < 6 ? "training" : "done";
      const rounds = state === "training" ? [{ pictures: 800, ap50: 0.5 }] : [];
      const now = { id: asked!.id, state, rounds, progress: looks / 6, seconds_left: 90 };
      return { ...now, seconds: 200, score: state === "fetching" ? null : score };
    }
    const label = { class_id: "ship", kind: "bbox", data: SHIP, confidence: 0.8 };
    return { labels: [label] };
  };
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(answer(request.url!, Buffer.concat(parts).toString())));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked: () => asked!,
    close: () => server.close(),
  };
}

test("one click makes a model from finished labels, and another has it label the rest", async ({
  world,
}) => {
  test.slow();
  const { api, page } = world.owner;
  const server = await modelServer();
  const { id: dataset } = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/datasets`, {
    name: "Harbor",
  });
  // Fifty frames of five videos, in which nothing moves.
  const scenes = await Promise.all(
    [13, 14, 15, 16, 17].map((n) =>
      readFile(`../api/openannotate_server/samples/animals/photo-${n}.jpg`),
    ),
  );
  const names = Array.from({ length: 50 }, (_, n) => `ship-${n}.jpg`);
  const labels = names.slice(0, 40).map((key) => {
    const ship = { class_id: "ship", kind: "bbox", data: SHIP };
    return JSON.stringify({ key, labels: [ship] });
  });
  const send = async (contents: { name: string; data: Buffer }[]) => {
    const targets = await api.call<Schemas["UploadTarget"][]>(
      "POST",
      `/datasets/${dataset}/uploads`,
      { files: contents.map(({ name, data }) => ({ name, size: data.length })) },
    );
    await Promise.all(
      targets.map(({ url, headers }, n) =>
        page.request.put(url, { data: contents[n]!.data, headers }),
      ),
    );
    return targets.map(({ name, uri }) => ({ key: name, uri }));
  };
  const sent = await send(names.map((name, n) => ({ name, data: scenes[n % 5]! })));
  const items = sent.map((item, n) => ({ ...item, metadata: { video: `video ${n % 5}` } }));
  await api.call("POST", `/datasets/${dataset}/items`, { items });
  const project = await api.call<Project>("POST", `/orgs/${world.orgId}/projects`, {
    name: "Ships",
    modality: "image",
    dataset_id: dataset,
    label_schema: { classes: [{ id: "ship", name: "Ship", color: "#0072b2", kinds: ["bbox"] }] },
  });
  await expect.poll(async () => (await world.open(project)).length, { timeout: 30_000 }).toBe(50);
  const [file] = await send([{ name: "labels.jsonl", data: Buffer.from(labels.join("\n")) }]);
  const brought = await api.call<{ id: string }>("POST", `/projects/${project.id}/label-imports`, {
    uri: file!.uri,
    format: "openannotate",
    use_as: "final",
    origin: "Ada",
  });
  await api.done(brought.id);
  const unread = () =>
    api.call<{ count: number }>("POST", `/datasets/${dataset}/items/count`, {
      state: "processing",
    });
  await expect.poll(async () => (await unread()).count).toBe(0);
  const index = await api.call<{ id: string }>("POST", `/datasets/${dataset}/index`);
  await api.done(index.id);

  // Without a model server the page says what it takes.
  await page.goto(`/projects/${project.id}/models`);
  const training = page.getByRole("region", { name: "A model from your labels" });
  await expect(training.getByText("labels in 40 finished pictures to learn from")).toBeVisible();
  await expect(training.getByText("Training needs the model server.")).toBeVisible();
  await training.getByRole("link", { name: "Connect a model server" }).click();
  const form = page.getByRole("dialog", { name: "OpenAnnotate model server" });
  await form.getByLabel("Address").fill(server.url);
  await form.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByRole("dialog", { name: "Model server" })).toContainText(
    "Trains a model on the labels of a project",
  );
  await page.goto(`/projects/${project.id}/models`);

  // Frames of a video in both parts would make it look better than it is.
  const flattery = page.getByText(/look almost the same as one/);
  await expect(training.getByText("5 of 5 pictures for checking")).toBeVisible({ timeout: 45_000 });
  await training.getByRole("button", { name: "Keep each video together" }).click();
  await expect(training.getByLabel("Keep together")).toHaveText("The same video (5 videos)");
  await expect(flattery).toBeHidden();
  await training.getByRole("button", { name: "Train a model" }).click();
  await expect(training.getByText("Training a model on your labels")).toBeVisible();
  await expect(training.getByText("Ships 1 finds")).toBeVisible({ timeout: 60_000 });
  await expect(training.getByText(/objects in pictures it has not seen/)).toBeVisible();
  await expect(flattery).toBeHidden();
  expect(
    server
      .asked()
      .examples.map((e) => e.checking)
      .filter(Boolean),
  ).toHaveLength(8);

  await training.getByRole("button", { name: "Label the other 10 pictures" }).click();
  const labeled = async () =>
    (await api.call<Schemas["ProjectTraining"]>("GET", `/projects/${project.id}/training`)).labeling
      ?.result;
  await expect.poll(labeled, { timeout: 30_000 }).toMatchObject({ labeled: 10 });
  await expect(training.getByText("It marked 10 objects in 10 pictures.")).toBeVisible();
  await expect(training.getByRole("link", { name: "Correct its labels" })).toBeVisible();
  const [task] = await world.open(project);
  await take(page, task!);
  await ready(page);
  await expect(page.getByText("1 suggestion to check")).toBeVisible();
  server.close();

  // An export says the same, and has the same way out.
  await page.goto(`/projects/${project.id}/export`);
  await page.getByRole("radio", { name: "80 / 20" }).click();
  await expect(page.getByText(/in val, \d+ look almost the same as one in train/)).toBeVisible();
  await page.getByRole("button", { name: "Keep each video together" }).click();
  await expect(page.getByText("8 images, 1 video, 20%")).toBeVisible();
  await expect(flattery).toBeHidden();
});
