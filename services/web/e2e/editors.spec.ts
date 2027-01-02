/** Labels on documents, scans, recordings, conversations and pages of photos, and what the server gets. */
import type { components } from "../src/api/schema";
import {
  type Box,
  drag,
  expect,
  expectClose,
  type Label,
  pictureOn,
  stored,
  take,
  test,
  type Workspace,
} from "./world";

type Schemas = components["schemas"];

/** The answers of a task: question, or question@part, and the value. */
const answersIn = (labels: Label[]) =>
  Object.fromEntries(
    labels.map(({ class_id, data }) => {
      const { target, value } = data as Schemas["Answer"];
      return [target ? `${class_id}@${target}` : class_id, value];
    }),
  );

test("a field of an invoice is stored on its page, in points, with its text", async ({ world }) => {
  const project = await world.sample("invoices");
  const { owner } = world;
  const { page } = owner;
  const task = (await world.open(project)).find((t) => t.item_key === "copperline-hardware.pdf")!;
  await take(page, task);
  await page.getByRole("button", { name: "Remove all" }).click();
  // Where words stand in the file, as pdftotext tells it, and what the bar says about the label then.
  const field = page.getByRole("textbox", { name: "Text as printed" });
  const around = async ([x0, y0, x1, y1]: [number, number, number, number], text: string) => {
    await expect(async () => {
      const at = await pictureOn(page);
      await drag(page, at([x0 - 3, y0 - 3]), at([x1 + 3, y1 + 3]));
      // The words of a page are there a moment after its picture.
      if ((await field.inputValue()) !== text)
        await page.getByRole("button", { name: "Undo" }).click();
      await expect(field).toHaveValue(text, { timeout: 500 });
    }).toPass();
  };

  await page.keyboard.press("3");
  await around([48, 231, 91.5, 242], "884-1207");
  await page.keyboard.press("PageDown");
  await expect(page.getByRole("textbox", { name: "Page", exact: true })).toHaveValue("2");
  await page.keyboard.press("0");
  await around([493.3, 177.3, 547, 190.7], "$12,714.81");

  const labels = await stored(owner, task);
  expect(labels).toHaveLength(2);
  const [number, total] = ["number", "total"].map((id) => labels.find((l) => l.class_id === id)!);
  expect(number).toMatchObject({
    kind: "bbox",
    data: { page: 0 },
    attributes: { text: "884-1207" },
  });
  expectClose(number!.data as Box, { x: 48, y: 231, w: 43.5, h: 11 }, 2);
  expect(total).toMatchObject({
    kind: "bbox",
    data: { page: 1 },
    attributes: { text: "$12,714.81" },
  });
  expectClose(total!.data as Box, { x: 493.3, y: 177.3, w: 53.7, h: 13.4 }, 2);
});

test("a click on a car puts a box around it, which turns with the keyboard", async ({ world }) => {
  const project = await world.sample("lidar");
  const { owner } = world;
  const { page } = owner;
  await page.emulateMedia({ reducedMotion: "reduce" }); // the camera jumps and does not fly
  const task = (await world.open(project)).find((t) => t.item_key === "street-2.laz")!;
  await take(page, task);
  const scan = page.getByRole("application", { name: /^Scan/ });
  await expect(page.getByRole("button", { name: "Box", exact: true })).toBeVisible();

  // Go to a parked car that was suggested, throw the suggestion away, and click the car.
  await page.getByRole("button", { name: /labels of Car$/ }).click();
  const suggested = page.getByRole("button", { name: "Car 2", exact: true });
  await expect(suggested).toContainText("4 m"); // from the sensor
  await suggested.scrollIntoViewIfNeeded(); // nobody scrolls and clicks in the same moment
  await suggested.dblclick();
  const place = (await scan.locator("[data-pane=main]").boundingBox())!;
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Remove all" }).click();
  await expect(page.getByText("to check")).toBeHidden();
  await page.keyboard.press("1");
  await page.mouse.click(place.x + place.width / 2, place.y + place.height / 2);
  const cuboid = async () => {
    const labels = await stored(owner, task);
    expect(labels).toMatchObject([{ class_id: "car", kind: "cuboid", source: "human" }]);
    return labels[0]!.data as Schemas["Cuboid"];
  };
  // The street was simulated, so the size and the place of every car are known.
  const { center, size, rotation } = await cuboid();
  expectClose(center, [-1.118, -3.669, -1.09], 0.1);
  expectClose(size, [3.9, 1.72, 1.5], 0.1);
  expectClose(rotation!, [0, 0, -1.6], 1);

  await page.keyboard.press("Shift+Q");
  for (let i = 0; i < 5; i++) await page.keyboard.press("q");
  const turned = await cuboid();
  expect(turned).toMatchObject({ center, size });
  expectClose(turned.rotation!, [0, 0, rotation![2] + 15], 0.01);
});

test("a box placed once goes with its car through a drive", async ({ world }) => {
  const project = await world.sample("lidar");
  const { owner } = world;
  const { page } = owner;
  await page.emulateMedia({ reducedMotion: "reduce" });
  const task = (await world.open(project)).find((t) => t.item_key === "street-drive.zip")!;
  await take(page, task);
  await expect(page.locator("[data-frame]")).toHaveText("0");

  // From above, the second parked car on the right is always at the same place.
  await page.keyboard.press("t");
  await page.keyboard.press("1");
  const scan = page.getByRole("application", { name: /^Scan/ });
  const place = (await scan.locator("[data-pane=main]").boundingBox())!;
  await page.mouse.click(place.x + place.width / 2 + 51, place.y + place.height / 2 - 101);
  await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeVisible();
  await page
    .getByRole("radio", { name: "Parked" })
    .or(page.getByRole("button", { name: "Parked" }))
    .click();

  // A box in the air is asked about, and can be corrected.
  await page.getByRole("button", { name: "Size and position" }).click();
  const height = page.getByLabel("Z, m");
  await height.fill("8");
  await height.press("Enter");
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  const question = page.getByRole("dialog", { name: "Car has no points in it" });
  await question.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: /^Undo/ }).click();

  await scan.focus();
  await page.keyboard.press("a");
  await expect(page.getByText(/^Following/)).toBeHidden();
  await page.keyboard.press("End");
  await page.getByRole("button", { name: "Size and position" }).click();
  await expect(page.getByText("Frames 0 to 7, 1 keyframe")).toBeVisible();
  await expect(page.getByText("As in keyframe 0")).toBeVisible();
  // The sensor went 8.4 m further, so the car is now behind it. It is still full of points.
  await expect(page.getByLabel("X, m")).toHaveValue(/^-1\.[1-4]/);
  await expect(page.getByText(/^\d,\d{3} points, \d/)).toBeVisible();

  const [label] = await stored(owner, task);
  const { keyframes } = label!.data as Schemas["Track"];
  expect(keyframes.map((k) => k.frame)).toEqual([0]);
  const { center, size } = keyframes[0]!.shape as Schemas["Cuboid"];
  expectClose(center, [7.2, -3.6, -1.09], 0.1);
  expectClose(size, [3.9, 1.72, 1.5], 0.1);
});

test("a click on a car behind, in the picture of that camera, puts a box around it", async ({
  world,
}) => {
  const project = await world.sample("lidar");
  const { owner } = world;
  const { page } = owner;
  await page.emulateMedia({ reducedMotion: "reduce" });
  const task = (await world.open(project)).find((t) => t.item_key === "street-drive.zip")!;
  await take(page, task);
  await page.getByRole("button", { name: "Camera front" }).click();
  await page.getByRole("menuitemcheckbox", { name: "rear" }).click();
  await expect(page.getByRole("button", { name: "Camera rear" })).toBeVisible();

  await page.keyboard.press("1");
  const picture = (await page.locator("[data-pane=camera]").boundingBox())!;
  // The side of the car, in the 800 × 450 pixels of the picture.
  await page.mouse.click(
    picture.x + (165 / 800) * picture.width,
    picture.y + (293 / 450) * picture.height,
  );
  const [label] = await stored(owner, task);
  expect(label).toMatchObject({ class_id: "car", source: "human" });
  const [{ frame, shape }] = (label!.data as Schemas["Track"]).keyframes as [Schemas["Keyframe"]];
  expect(frame).toBe(0);
  // Its far end is out of sight, so the box may end 30 cm before it.
  const { center, size } = shape as Schemas["Cuboid"];
  expectClose(center, [-6.5, -3.5, -1.09], 0.15);
  expectClose(size, [4.6, 1.84, 1.5], 0.3);
});

test("a turn of a speaker is stored with its times and its words", async ({ world }) => {
  const project = await world.sample("voices");
  const { owner } = world;
  const { page } = owner;
  const task = (await world.open(project)).find((t) => t.item_key === "barber-in-a-hurry.mp3")!;
  await take(page, task);
  await page.getByRole("button", { name: "Remove all" }).click();
  // Edges snap to sounds, which are known once the waveform is there.
  await expect(page.getByRole("button", { name: /^\d+ sounds without a label/ })).toBeVisible();
  const { item } = await owner.api.call<Workspace>("GET", `/tasks/${task.id}`);
  const wave = (await page.getByRole("application", { name: /^Waveform/ }).boundingBox())!;
  const names = 120; // pixels at the left, for the names of the classes
  const at = (ms: number): [number, number] => [
    wave.x + names + (ms / item.duration_ms!) * (wave.width - names),
    wave.y + 60,
  ];

  // The barber's collision is told by the second speaker, from 9.02 to 18.60 seconds.
  await page.keyboard.press("2");
  await drag(page, at(9020), at(18600));
  const words = page.getByRole("textbox", { name: /^What is said at/ });
  await expect(words).toBeFocused();
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(page.locator("[data-position]")).toHaveText(/^0:1\d/); // it is really playing
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Play", exact: true }).first()).toBeVisible();
  await page.keyboard.type("It was the barber.");

  const turn = async () => {
    const labels = await stored(owner, task);
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatchObject({
      class_id: "speaker_2",
      kind: "segment",
      data: { text: "It was the barber." },
    });
    return labels[0]!.data as Schemas["Segment"];
  };
  const drawn = await turn();
  expectClose(drawn, { start_ms: 9020, end_ms: 18600 }, 150);

  await page.keyboard.press("Escape"); // the next key is for the next segment, so go back to this
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Shift+Z");
  await page.keyboard.press("b");
  expect(await turn()).toMatchObject({
    start_ms: drawn.start_ms - 100,
    end_ms: drawn.end_ms + 10,
  });
});

test("a mistake of an agent is stored with the step in which it happened", async ({ world }) => {
  const project = await world.sample("agent-traces");
  const { owner } = world;
  const { page, api } = owner;
  const task = (await world.open(project)).find((t) => t.item_key === "call-with-three-cities")!;
  await take(page, task);
  const before = answersIn(await stored(owner, task));

  const mistake = "São Paulo is three hours behind";
  await page.getByText(mistake).click();
  await page.keyboard.press("3"); // a wrong conclusion
  await page.keyboard.type("Look up the time difference for that date.");
  await page.keyboard.press("Tab");
  await page.keyboard.press("1"); // the agent noticed it later

  const { item } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
  const { messages } = item.content as { messages: { content: string }[] };
  const step = messages.findIndex((m) => m.content?.includes(mistake));
  expect(answersIn(await stored(owner, task))).toEqual({
    ...before,
    [`step@messages/${step}`]: "wrong_conclusion",
    [`should_have@messages/${step}`]: "Look up the time difference for that date.",
    [`recovered@messages/${step}`]: true,
  });
});

test("a rubric is graded with the keyboard, and shows the points that its answers are worth", async ({
  world,
}) => {
  const project = await world.sample("rubric");
  const { owner } = world;
  const { page } = owner;
  const task = (await world.open(project)).find((t) => t.item_key === "contract-notice")!;
  await take(page, task);

  // Every criterion has a suggested answer. Here the first and the third are wrong.
  const reason = "The four weeks do not apply to this contract.";
  await page.keyboard.press("2");
  await page.getByLabel(/^Reason for/).fill(reason);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.press("1");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Enter");

  const labels = await stored(owner, task);
  expect(labels.filter((l) => l.source === "model" && !l.edited)).toEqual([]);
  const criteria = project.label_schema.questions!;
  const answers = criteria.map((q) => answersIn(labels)[`${q.id}@responses/a`]);
  expect(answers).toEqual([false, false, true, true, true, false, false]);
  expect(labels.find((l) => l.class_id === criteria[0]!.id)!.data).toMatchObject({
    note: reason,
  });
  const sum = (weights: number[]) => weights.reduce((a, b) => a + b, 0);
  const reached = sum(criteria.map((q, i) => (answers[i] ? q.weight! : 0)));
  const possible = sum(criteria.map((q) => Math.max(q.weight!, 0)));
  const points = `Points${reached} of ${possible}`;
  await expect(page.getByText(points, { exact: true })).toBeVisible();
});

test("eight photos are answered with the keyboard and submitted together", async ({ world }) => {
  const project = await world.sample("animals");
  const { page, api } = world.owner;
  await page.goto(`/projects/${project.id}/grid`);
  const photos = page.getByRole("group", { name: "Items" }).locator("img");
  await expect(photos.nth(8)).toBeVisible();
  const keys = await photos.evaluateAll((all) =>
    all.slice(0, 8).map((p) => (p as HTMLImageElement).alt),
  );

  // The first question of all eight, then the second one.
  const [species, count] = project.label_schema.questions!.map((q) => q.options!.map((o) => o.id));
  for (let i = 0; i < 8; i++) await page.keyboard.press(String(i + 1));
  await page.keyboard.press("]");
  for (let i = 0; i < 8; i++) await page.keyboard.press(String((i % 4) + 1));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Submitted 8 items", { exact: true })).toBeVisible();

  const { items } = await api.call<Schemas["Page_TaskRow_"]>(
    "POST",
    `/projects/${project.id}/tasks/query`,
    { limit: 100, filter: { states: ["review", "done"] } },
  );
  expect(items.map((t) => t.item_key).sort()).toEqual([...keys].sort());
  for (const [i, key] of keys.entries()) {
    const { id } = items.find((t) => t.item_key === key)!;
    const { annotations } = await api.call<Workspace>("GET", `/tasks/${id}`);
    expect(answersIn(annotations), key).toEqual({ species: species![i], count: count![i % 4] });
  }
});

/** The kinds of work, and keys that the tests above or their readers use there. */
const KEYS: [sample: string, page: "task" | "grid", keys: string[]][] = [
  ["street", "task", ["Box", "Brush", "Car", "Undo", "Redo"]],
  ["crossing", "task", ["Next frame, hold to go on", "10 frames further", "10 frames back"]],
  ["invoices", "task", ["Next page", "Invoice number", "Go through the labels one by one"]],
  ["lidar", "task", ["Go to the selected box", "Turn left by 1°, with Shift by 10°"]],
  [
    "voices",
    "task",
    ["Play or pause, also while typing", "Start 10 ms earlier, with Shift 100 ms"],
  ],
  ["agent-traces", "task", ["First answer", "Next question", "Smaller text"]],
  ["rubric", "task", ["First answer", "Next question"]],
  ["news", "task", ["Person", "Undo"]],
  ["animals", "grid", ["Bison", "Next question", "Submit what is answered"]],
];

test("every editor fits on a small screen and lists its keys", async ({ world }) => {
  test.slow(); // nine projects
  const { page } = world.owner;
  await page.setViewportSize({ width: 1024, height: 700 });
  for (const [sample, where, keys] of KEYS) {
    const project = await world.sample(sample);
    await test.step(sample, async () => {
      if (where === "grid") await page.goto(`/projects/${project.id}/grid`);
      else {
        // The longest document, because only documents with several pages have keys to turn them.
        const tasks = await world.open(project);
        const long = tasks.find((t) => t.item_key === "copperline-hardware.pdf");
        await take(page, long ?? tasks[0]!);
      }
      const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      await expect(async () => {
        // Some keys come only when the picture, the pages or the scan are there.
        if (!(await help.isVisible())) await page.keyboard.press("?");
        for (const key of keys)
          await expect(help.getByRole("term").getByText(key, { exact: true })).toBeVisible({
            timeout: 500,
          });
      }).toPass({ timeout: 15_000 });
      await page.keyboard.press("Escape");
      await expect(help).toBeHidden();

      await expect(page.getByRole("button", { name: /^Submit/ })).toBeInViewport({ ratio: 1 });
      const bar = await page
        .getByRole("banner")
        .getByRole("button")
        .evaluateAll((all) => all.map((button) => button.getBoundingClientRect().toJSON()));
      for (const [i, { left }] of bar.entries())
        if (i) expect(left, `button ${i + 1} at the top`).toBeGreaterThanOrEqual(bar[i - 1]!.right);
      const tooWide = () => document.documentElement.scrollWidth - window.innerWidth;
      expect(await page.evaluate(tooWide)).toBeLessThanOrEqual(0);
    });
  }
});

/** Two people for four seconds, each on a channel of their own: when they make a sound, in ms. */
function conversation(...turns: [start: number, end: number][]): Buffer {
  const [rate, seconds] = [8000, 4];
  const file = Buffer.alloc(44 + rate * seconds * 4);
  file.write("RIFF", 0);
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); // as it is, not compressed
  file.writeUInt16LE(2, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate * 4, 28);
  file.writeUInt16LE(4, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36);
  file.writeUInt32LE(file.length - 44, 40);
  for (let i = 0; i < rate * seconds; i++) {
    for (const [channel, [start, end]] of turns.entries()) {
      const isLoud = i >= (start * rate) / 1000 && i < (end * rate) / 1000;
      const value = isLoud ? 12000 * Math.sin((2 * Math.PI * 300 * i) / rate) : 0;
      file.writeInt16LE(Math.round(value), 44 + 4 * i + 2 * channel);
    }
  }
  return file;
}

test("who speaks over somebody else is found on their own microphone", async ({ world }) => {
  const { api, page } = world.owner;
  const { id: dataset } = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/datasets`, {
    name: "Calls",
  });
  const sound = conversation([400, 3000], [1500, 2100]);
  const files = [{ name: "call.wav", size: sound.length }];
  const [target] = await api.call<Schemas["UploadTarget"][]>(
    "POST",
    `/datasets/${dataset}/uploads`,
    { files },
  );
  const { url, headers, uri } = target!;
  await page.request.put(url, { data: sound, headers });
  await api.call("POST", `/datasets/${dataset}/items`, { items: [{ key: "call.wav", uri }] });
  const templates = await api.call<Schemas["SchemaTemplate"][]>("GET", "/schema-templates");
  const project = await api.call<Schemas["ProjectDetail"]>(
    "POST",
    `/orgs/${world.orgId}/projects`,
    {
      name: "Calls",
      modality: "audio",
      dataset_id: dataset,
      label_schema: templates.find((t) => t.id === "speech-transcription")!.label_schema,
    },
  );
  // The waveform is measured before anybody gets the recording.
  await expect.poll(async () => (await world.open(project)).length).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);

  await expect(page.getByRole("button", { name: "2 sounds without a label" })).toBeVisible();
  await page.keyboard.press("h");
  await page.keyboard.type("So we went home. [la");
  await page.getByRole("option", { name: "[laughter]" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "1 sound without a label" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await page.keyboard.type("Mm-hm.");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /without a label/ })).toBeHidden();

  const labels = await stored(world.owner, task!);
  const said = labels.map(({ class_id, data }) => [class_id, (data as Schemas["Segment"]).text]);
  expect(said.sort()).toEqual([
    ["speaker_1", "So we went home. [laughter]"],
    ["speaker_2", "Mm-hm."],
  ]);
  const second = labels.find((l) => l.class_id === "speaker_2")!.data as Schemas["Segment"];
  expectClose(second, { start_ms: 1500, end_ms: 2100 }, 100);
});
