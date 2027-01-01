import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, type Project, ready, saved, takeNext, test } from "./world";

interface Asked {
  model: string;
  stream?: boolean;
  messages: { role: string; content: string }[];
}

/** Two pretended models behind one address. They say who they are only through what they answer. */
async function models(): Promise<{ url: string; asked: Asked[]; close: () => void }> {
  const asked: Asked[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (part) => {
      text += part;
    });
    request.on("end", async () => {
      if (request.method === "GET") {
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify({ data: [{ id: "good" }, { id: "poor" }] }));
      }
      const body: Asked = JSON.parse(text);
      const last = body.messages.at(-1)!.content;
      const answer = body.model === "good" ? `Gladly. About “${last}”: ask them.` : "No idea.";
      if (!body.stream) {
        response.setHeader("content-type", "application/json");
        const choices = [{ message: { role: "assistant", content: answer } }];
        return response.end(JSON.stringify({ choices }));
      }
      asked.push(body);
      response.setHeader("content-type", "text/event-stream");
      for (const content of answer.split(/(?<= )/)) {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        await new Promise((wait) => setTimeout(wait, 20));
      }
      const choices = [{ delta: {}, finish_reason: "stop" }];
      response.end(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, asked, close: () => server.close() };
}

/** Connects a model from where somebody chooses who answers. */
async function connect(page: Page, url: string, name: string, model: string): Promise<void> {
  await page.getByRole("button", { name: /^Connect (a|another) model$/ }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: /^vLLM/ }).click();
  await sheet.getByLabel("Address").fill(url);
  await sheet.getByLabel("Model", { exact: true }).fill(model);
  await sheet.getByLabel("Name", { exact: true }).fill(name);
  await sheet.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(sheet.getByText("It works")).toBeVisible();
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(
    page.getByRole("list", { name: "Who answers" }).getByText(name, { exact: true }),
  ).toBeVisible();
}

const better = (page: Page) => page.getByRole("button", { name: /^[AB] is much better$/ });

/** Writes a message and prefers the answer of the good model, wherever it stands. */
async function say(page: Page, message: string): Promise<void> {
  const field = page.getByLabel("Your message");
  await expect(field).toBeFocused(); // nobody has to click before they write
  await field.fill(message);
  await field.press("Enter");
  await expect(page.locator("[data-active]")).toBeVisible(); // the answers are complete
  await expect(better(page)).toHaveCount(2);
  const isFirst = await page
    .getByRole("article", { name: "Answer A" })
    .last()
    .getByText("Gladly.")
    .isVisible();
  await page.keyboard.press(isFirst ? "1" : "7");
}

test("people talk with two models, and what they prefer and correct trains the next one", async ({
  world,
}) => {
  const { page, api } = world.owner;
  const { url, asked, close } = await models();

  // A project from the template, with models that are connected on the way.
  await page.goto("/projects/new");
  await page
    .getByRole("link", { name: /talk with models/i })
    .first()
    .click();
  await page.getByRole("radio", { name: "Compare two answers" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("One topic on each line").fill("Cancel a hotel\nPlan a dinner");
  await expect(page.getByText("2 conversations.")).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await connect(page, url, "Tuned", "good");
  await expect(page.getByText("One more model")).toBeVisible(); // its place is there already
  await connect(page, url, "Base", "poor");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Name of the project").fill("Hotel desk");
  await page.getByRole("button", { name: /^Reviewed/ }).click();
  await page.getByRole("button", { name: "All", exact: true }).click();
  await page.getByRole("button", { name: "Create project" }).click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
  await world.settled();
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const project = await api.call<Project>("GET", `/projects/${id}`);

  // Another project from the same topics has nothing to label, and leads back to talking.
  await page.goto("/projects/new");
  await expect(page.getByText("Nobody has talked about this yet")).toBeVisible();
  await page.getByRole("link", { name: "Let people talk with models" }).click();
  await expect(page.getByText("2 conversations.")).toBeVisible();

  // Somebody holds a conversation. They never learn who answers.
  const ann = await world.person("Ann", "annotator", project);
  await ann.page.goto(`/projects/${id}/label`);
  await ann.page.waitForURL(/\/tasks\//);
  const sheet = ann.page.getByRole("region", { name: "Instructions" });
  await expect(sheet).toBeVisible();
  await ann.page.keyboard.press("Escape");
  await expect(ann.page.getByRole("heading", { name: "Cancel a hotel" })).toBeVisible();
  await say(ann.page, "I am ill");
  await say(ann.page, "Write to them for me");
  expect(asked).toHaveLength(4);
  expect(asked.at(-1)!.messages).toEqual([
    { role: "user", content: "I am ill" },
    { role: "assistant", content: "Gladly. About “I am ill”: ask them." },
    { role: "user", content: "Write to them for me" },
  ]);
  const task = new URL(ann.page.url()).pathname.split("/").at(-1)!;
  expect(JSON.stringify(await ann.api.call("GET", `/tasks/${task}`))).not.toMatch(/Tuned|Base/);

  // They write what it should have said, and the conversation survives a reload.
  await ann.page.getByRole("button", { name: /Write a better/ }).click();
  await ann.page.getByLabel("Better answer").fill("Dear team, I am ill and cannot come.");
  await ann.page.getByRole("button", { name: "Save this answer" }).click();
  await expect(ann.page.getByRole("textbox", { name: "Better answer" })).toBeHidden(); // stored
  await saved(ann.page);
  await ann.page.reload();
  await expect(ann.page.getByText("I am ill and cannot come").first()).toBeVisible();
  // What they did not prefer before is one click away, with what was asked about it.
  const earlier = ann.page.getByRole("region", { name: "Message 1" });
  await earlier.getByRole("button", { name: "Show answer", pressed: false }).click();
  await expect(earlier.getByText("No idea.")).toBeVisible();
  await expect(ann.page.getByText("Message 1 of 2")).toBeVisible();
  await ann.page.getByRole("button", { name: "Yes" }).click();
  await ann.page.getByRole("button", { name: "Submit" }).first().click();
  await expect(ann.page.getByText("Submitted", { exact: true })).toBeVisible();

  // A reviewer reads it, and then there is a result for those who chose the models.
  await page.goto(`/projects/${id}/label?stage=review`);
  await ready(page);
  await expect(page.getByText("Write to them for me", { exact: true })).toBeVisible();
  // Both answers to every message are in sight, also those that it did not go on with.
  await expect(page.getByText("No idea.")).toHaveCount(2);
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByText("Accepted", { exact: true })).toBeVisible();
  await page.goto(`/projects/${id}/quality/preferred`);
  await expect(page.getByText("is preferred in 2 of 2 comparisons with Base")).toBeVisible();

  const rows = (format: string) =>
    world.exported(project, format, (archive) =>
      execFileSync("unzip", ["-p", archive, "jsonl/train.jsonl"], { encoding: "utf8" })
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
  const pairs = await rows("trl_preference");
  expect(pairs.map((r) => r.rejected.at(-1).content)).toContain("No idea.");
  expect(pairs.map((r) => r.chosen.at(-1).content)).toContain(
    "Dear team, I am ill and cannot come.",
  );
  const [whole] = await rows("trl_sft");
  expect(whole.messages.map((m: { content: string }) => m.content)).toEqual([
    "I am ill",
    "Gladly. About “I am ill”: ask them.",
    "Write to them for me",
    "Dear team, I am ill and cannot come.",
  ]);
  close();
});

test("a question that a key goes to is never hidden by the bar at the lower edge", async ({
  world,
}) => {
  const { page, api } = world.owner;
  const { url, close } = await models();
  const org = world.orgId;
  const [good, poor] = await Promise.all(
    ["good", "poor"].map((model) =>
      api.call<{ id: string }>("POST", `/orgs/${org}/models`, {
        name: model,
        kind: "openai",
        url,
        model,
      }),
    ),
  );
  // More questions about the answers than fit, and below them the one that compares them.
  const words = ["safe", "right", "complete", "polite", "short", "clear", "useful", "honest"];
  const questions = [
    ...words.map((word) => ({
      id: word,
      title: `Is it ${word}?`,
      type: "boolean",
      scope: "response",
      required: true,
    })),
    { id: "order", title: "From best to worst", type: "ranking", required: true },
  ];
  const speakers = [good, poor, good].map((model) => ({ model_id: model!.id }));
  const project = await api.call<Project>("POST", `/orgs/${org}/projects`, {
    name: "Long answers",
    modality: "chat",
    topics: ["Say something long"],
    label_schema: { questions },
    workflow: { talk: { models: speakers, answers: 3 } },
  });
  await takeNext(page, project);
  const field = page.getByLabel("Your message");
  await field.fill("Tell me everything about it, and leave nothing out. ".repeat(20));
  await field.press("Enter");
  await expect(page.getByRole("group", { name: "Is it safe?" })).toBeVisible();

  const asked = page.locator("[data-active]");
  for (const { title } of questions) {
    await expect(asked).toHaveAccessibleName(title);
    const isSeen = () =>
      asked.evaluate((question) => {
        const { x, y, width, height } = question.getBoundingClientRect();
        return question.contains(document.elementFromPoint(x + width / 2, y + height - 4));
      });
    await expect.poll(isSeen, `${title} is in sight`).toBe(true);
    await page.keyboard.press("1"); // the first answer, and on to the next question
  }
  close();
});
