/**
 * Takes the pictures of README.md, docs/ and the public site from an installation with invented work.
 *
 *     just pictures                     # all of them, in about two minutes
 *     just pictures label-video map     # some
 *
 * PICTURES says what each one shows. A picture that cannot be taken stops the script.
 *
 * Four pictures in docs/images are taken by hand, because they need the model server or real data:
 *
 * - models-words: start `just up --models --phrases`, add the example "Wildlife cameras", type the
 *   words on the picture under Models, "Words and limits". The window at 1240 by 820, double size.
 * - models-trained and data-keep-together: 700 photos of ten videos of SeaDronesSee. The window at
 *   1240 wide, double size, and of the export only "Split", before and after the click.
 * - label-series: two patients of UPENN-GBM. The window at 1280 by 860, dark, one and a half size.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { installation, OWNER, PASSWORD } from "./installation.mjs";

const DOCS = join(import.meta.dirname, "../../docs/images");
const SITE = join(import.meta.dirname, "src/site/phones");
const MOST_BYTES = 200_000;
/** GitHub shows pictures 830 pixels wide, so text has to be large in a small window. */
const WIDE = windowOf(1060, 680);
/** An editor needs this much, so that its bar stands between playing and zoom as on most screens. */
const EDITOR = windowOf(1280, 800, 1.5);
const PHONE = {
  viewport: { width: 390, height: 780 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
};

/** The screens of phones on the public site, which are taken in both themes. */
const SITE_PHONES = [
  { name: "outline", page: "/tasks/{Street and}/fishing-boats-sopot.jpg", steps: zoomToTheBow },
  { name: "settle", page: "/projects/{Aerial}/tasks", steps: settleOverpasses },
  { name: "cloud", page: "/tasks/{Street in 3D}/street-1.laz" },
  { name: "voice", page: "/tasks/{Voices}/barber-in-a-hurry.mp3" },
];

/**
 * The file, the page to open and what to do there before the picture. {Aerial} stands for the id of
 * the project whose name begins like that, [Aerial] for the dataset, and /tasks/{News}/school-meals
 * for the task about that item. Several `phones` become one picture.
 */
const PICTURES = [
  ...SITE_PHONES.flatMap((one) =>
    ["light", "dark"].map((theme) => ({
      ...one,
      name: `${one.name}-${theme}`,
      folder: SITE,
      size: PHONE,
      dark: theme === "dark",
    })),
  ),
  {
    name: "map",
    page: "/projects/{Aerial}/tasks",
    dark: true,
    size: windowOf(1240, 820),
  },
  {
    name: "phones",
    phones: [
      { page: "/", who: "lena@example.com" },
      { page: "/tasks/{Voices}/fire-at-the-haystack.mp3" },
      { page: "/tasks/{Assistant}/tenant-repairs" },
    ],
  },
  {
    name: "getting-started-project",
    page: "/projects/new",
    size: windowOf(1180, 740),
    async steps({ page }) {
      await page.getByText("Street and harbor").first().click();
      await page.getByRole("button", { name: "Continue" }).click();
    },
  },
  {
    name: "label-image",
    page: "/tasks/{Street and}/winter-square.jpg",
    size: EDITOR,
    async steps({ page }) {
      await labelIt({ page });
      await selectLabel({ page });
    },
  },
  {
    name: "find-rest",
    page: "/projects/{Street and}",
    size: EDITOR,
    steps: findTheRest,
  },
  {
    name: "label-review",
    page: "/tasks/{Street and}/traffic-taipei.jpg?stage=review",
    size: EDITOR,
    async steps({ page }) {
      await page.getByRole("button", { name: "Start reviewing" }).click();
    },
  },
  {
    name: "label-video",
    page: "/tasks/{Traffic}/crosswalk.mp4?frame=96",
    size: EDITOR,
    steps: selectLabel,
  },
  {
    name: "label-document",
    page: "/tasks/{Invoices}/fenwick-plumbing.pdf",
    size: EDITOR,
    steps: fitWidth,
  },
  {
    name: "document-text",
    page: "/tasks/{Pages of papers}/direct-preference-optimization.pdf",
    size: EDITOR,
    async steps({ page }) {
      await page.keyboard.press("Shift+D"); // the text beside the page
    },
  },
  {
    name: "label-table",
    page: "/tasks/{Pages of papers}/comfort-in-offices.pdf",
    size: EDITOR,
    async steps({ page }) {
      await page.getByRole("button", { name: "Table 1", exact: true }).click();
    },
  },
  { name: "label-text", page: "/tasks/{News}/school-meals", size: EDITOR },
  {
    name: "label-answers",
    page: "/tasks/{Assistant}/tenant-repairs",
    size: windowOf(1180, 860),
  },
  {
    name: "label-criteria",
    page: "/tasks/{Answers by}/vat-freelancer-laptop",
    size: windowOf(1300, 800),
    steps: labelIt,
  },
  {
    name: "label-rubric",
    page: "/tasks/{Write rubrics}/rosemary-turns-brown",
    size: windowOf(1300, 800),
    steps: takeTwo,
  },
  {
    name: "label-conversation",
    page: "/tasks/{Talk with}/conversation-1",
    size: windowOf(1180, 790),
  },
  {
    name: "label-agent",
    page: "/tasks/{Agent}/call-with-three-cities",
    async steps({ page }) {
      await page.keyboard.press("w"); // to the step that went wrong
    },
  },
  { name: "label-audio", page: "/tasks/{Voices}/fire-at-the-haystack.mp3", size: EDITOR },
  { name: "label-calls", page: "/tasks/{Birds}/forest-4.mp3", size: EDITOR },
  {
    name: "label-sounds",
    page: "/tasks/{Words and sounds}/looked-again.flac",
    size: EDITOR,
    async steps({ page }) {
      await page.keyboard.press("Shift+P"); // pitch
      await page.keyboard.press("Shift+O"); // formants
    },
  },
  {
    name: "label-time-series",
    page: "/tasks/{Heartbeats}/ecg-233.hea",
    dark: true,
    size: EDITOR,
    async steps({ page }) {
      await labelIt({ page });
      await settled(page);
      await page.getByRole("button", { name: "Remove all" }).click(); // what the model suggested
      await settled(page);
      await page.mouse.click(334, 250); // a normal beat, whose peak is right there
      await page.keyboard.press("Shift+J");
      await page.getByText(/^\d+ alike$/).waitFor();
      await page.mouse.move(530, 28); // away from the recording
      for (let i = 0; i < 2; i++) await page.keyboard.press("-");
    },
  },
  {
    name: "label-robot",
    page: "/tasks/{A robot}/episode-41.parquet",
    size: EDITOR,
    steps: cutEpisode,
  },
  {
    name: "label-drive",
    page: "/tasks/{Street in 3D}/street-drive.zip?frame=3",
    dark: true,
    size: EDITOR,
    async steps({ page }) {
      await page.getByRole("button", { name: /labels? of Cyclist$/ }).click();
      await page.getByRole("button", { name: "Cyclist 1", exact: true }).click();
      await page.getByRole("button", { name: "Larger picture" }).click();
    },
  },
  {
    name: "label-scan",
    page: "/tasks/{Organs}/abdomen-1.nii.gz",
    dark: true,
    size: EDITOR,
    async steps({ page }) {
      await page.getByRole("button", { name: /labels? of Liver$/ }).click();
      await page.getByRole("button", { name: "Liver 1", exact: true }).click();
    },
  },
  { name: "projects-settle", page: "/projects/{Aerial}/tasks", steps: settle },
  {
    name: "projects-agreement",
    page: "/projects/{Aerial}/quality",
    part: "main",
    size: windowOf(1060, 800),
  },
  {
    name: "models-learned",
    page: "/projects/{Aerial}",
    part: "main",
    size: windowOf(1240, 900),
    async steps({ page, api }) {
      await page.goto(`/projects/${await measureModel(api)}/models`);
      await page.getByRole("button", { name: "Let it help" }).waitFor({ timeout: 90_000 });
    },
  },
  {
    name: "models-first-pass",
    page: "/projects/{Aerial}",
    part: "main",
    async steps({ page, api }) {
      await page.goto(`/projects/${await measureModel(api)}/models`);
      await page.getByRole("button", { name: "Let it help" }).waitFor({ timeout: 90_000 });
      const run = page.getByRole("heading", { name: "Invented model" });
      await run.evaluate((name) => {
        name.style.scrollMarginTop = "6rem"; // clear of the bar with the name of the project
        name.scrollIntoView({ block: "start" });
      });
    },
  },
  {
    name: "models-objects",
    page: "/projects/{Wildlife}/objects",
    size: windowOf(1120, 700),
  },
  {
    name: "data-search",
    page: "/datasets/[Aerial]",
    async steps({ page }) {
      await page.getByPlaceholder("Describe or name it").fill("boats in the water");
    },
  },
  {
    name: "data-export",
    page: "/projects/{Street and}/export",
    part: "main",
    size: windowOf(1240, 760),
    async steps({ page }) {
      await page.getByText("YOLO", { exact: true }).click();
    },
  },
  {
    name: "export-robot",
    page: "/projects/{A robot}/export",
    part: "main",
    size: windowOf(1240, 1010),
    async steps({ page }) {
      await page.getByText("LeRobot", { exact: true }).click();
    },
  },
  {
    name: "moving-label-studio",
    page: "/projects/import",
    part: "main",
    async steps({ page, api }) {
      const file = await exported(api, "{News}", "label_studio");
      await page.getByText("Label Studio").click();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByRole("button", { name: "Choose files" }).click(),
      ]);
      await chooser.setFiles({ name: "News.zip", mimeType: "application/zip", buffer: file });
    },
  },
];

/** Cuts an episode where its subtasks begin, and stops before the last one has a name. */
async function cutEpisode({ page }) {
  await labelIt({ page });
  await page.getByRole("button", { name: "Remove all" }).click(); // what the model suggested
  await settled(page);
  const names = page.locator("[data-naming]");
  const lane = await page.locator("[data-gutter]").first().boundingBox();
  const all = await page.locator("[data-gutter]").locator("xpath=..").boundingBox();
  const from = lane.x + lane.width;
  const to = all.x + all.width;
  for (const [second, name] of [
    [0, "wait"],
    [0.87, "reach for the brick"],
    [4.83, "close the gripper"],
    [5.2, "carry it to the box"],
    [7.27, null],
  ]) {
    await page.mouse.click(from + ((to - from) * second) / 10.2, lane.y + 20);
    await page.keyboard.press("n");
    await names.waitFor();
    if (name) await names.getByText(name, { exact: true }).click();
  }
  await settled(page);
}

function windowOf(width, height, deviceScaleFactor = 2) {
  return { viewport: { width, height }, deviceScaleFactor };
}

async function selectLabel({ page }) {
  await page.keyboard.press("Tab");
}

/** Marks one car on a photo without labels, and lets the model in the browser find the others. */
async function findTheRest({ page, api }) {
  const id = (await addressOf(api, "/projects/{Street and}")).split("/").at(-1);
  const { org_id, label_schema } = await (await api.get(`/api/v1/projects/${id}`)).json();
  const dataset_id = (await addressOf(api, "/datasets/[Street and]")).split("/").at(-1);
  const body = { name: "Cars", modality: "image", dataset_id, label_schema };
  const project = await post(api, `/orgs/${org_id}/projects`, body);
  const [batch] = await (await api.get(`/api/v1/projects/${project.id}/batches`)).json();
  await finished(api, batch.job);
  await page.goto(await addressOf(api, "/tasks/{Cars}/motorway-groningen.jpg"));
  await labelIt({ page });
  await page.keyboard.press("1");
  const [left, top, scale] = await page
    .getByRole("application", { name: /^Picture/ })
    .evaluate((host) => {
      const [scale, x, y] = host.dataset.view.split(" ").map(Number);
      const place = host.getBoundingClientRect();
      return [place.x + x, place.y + y, scale];
    });
  const at = (x, y) => [left + x * scale, top + y * scale];
  await page.mouse.move(...at(106, 399));
  await page.mouse.down();
  await page.mouse.move(...at(212, 474), { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("Shift+J");
  await page.getByRole("button", { name: /^Keep [1-9]/ }).waitFor({ timeout: 120_000 });
}

/** Begins with the task that is open, and closes the instructions, which come up by themselves. */
async function labelIt({ page }) {
  await page.getByRole("button", { name: "Label", exact: true }).click();
  const submit = page.getByRole("button", { name: /^Submit/ });
  await submit
    .or(page.getByRole("dialog", { name: "Instructions" }))
    .first()
    .waitFor();
  await settled(page);
  await page.keyboard.press("Escape");
  await submit.waitFor();
}

/** Takes the first two of the criteria that a model suggested. */
async function takeTwo({ page }) {
  await labelIt({ page });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
}

async function fitWidth({ page }) {
  await page.keyboard.press("w");
}

async function settle({ page }) {
  await page.getByRole("button", { name: /^Settle \d/ }).click();
}

async function settleOverpasses({ page }) {
  await page.getByRole("button", { name: /^Show more of/ }).click();
  const group = page.getByRole("button", { name: /^Freeway or overpass/ });
  if ((await group.getAttribute("aria-expanded")) === "false") await group.click();
  await settle({ page });
  await page.getByRole("radio", { name: /^Overpass/ }).tap();
}

/** Moves two fingers apart, and what lies between them to the middle. */
async function zoomToTheBow({ page }) {
  const fingers = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) =>
    fingers.send("Input.dispatchTouchEvent", { type, touchPoints });
  for (let i = 0; i <= 12; i++) {
    const [x, y, apart] = [275 - 6 * i, 375 - (5 / 3) * i, 36 + (23 / 3) * i];
    await touch(i ? "touchMove" : "touchStart", [
      { x: x - apart, y, id: 1 },
      { x: x + apart, y, id: 2 },
    ]);
  }
  await touch("touchEnd", []);
}

// --- Taking pictures ---------------------------------------------------------------------

/** Waits until nothing has loaded or moved for a second, counted from now. */
async function settled(page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => {
    window.quietSince = undefined;
  });
  await page.waitForFunction(() => {
    const loading = "[aria-busy=true], [role=status][aria-label=Loading], .animate-pulse";
    const busy =
      document.querySelector(loading) ||
      [...document.images].some((image) => image.loading !== "lazy" && !image.complete) ||
      document.getAnimations().some((a) => a.playState === "running");
    if (busy) window.quietSince = undefined;
    else window.quietSince ??= performance.now();
    return !busy && performance.now() - window.quietSince > 1000;
  });
}

/** Puts pictures side by side and writes WebP, which the browser can and Playwright cannot. */
async function asWebp(browser, pngs) {
  const page = await browser.newPage();
  const url = await page.evaluate(
    async ([sources, most]) => {
      const load = async (source) => createImageBitmap(await (await fetch(source)).blob());
      const images = await Promise.all(sources.map(load));
      const gap = 48;
      const canvas = document.createElement("canvas");
      canvas.width = images.reduce((sum, image) => sum + image.width + gap, -gap);
      canvas.height = Math.max(...images.map((image) => image.height));
      const context = canvas.getContext("2d");
      let x = 0;
      for (const image of images) {
        context.save();
        context.beginPath();
        context.roundRect(x, 0, image.width, image.height, sources.length > 1 ? 48 : 0);
        context.clip();
        context.drawImage(image, x, 0);
        context.restore();
        x += image.width + gap;
      }
      for (const quality of [0.92, 0.85, 0.75, 0.6]) {
        const url = canvas.toDataURL("image/webp", quality);
        if (url.length * 0.75 < most) return url;
      }
      return null;
    },
    [pngs.map((png) => `data:image/png;base64,${png.toString("base64")}`), MOST_BYTES],
  );
  await page.close();
  if (!url) throw new Error(`it is larger than ${MOST_BYTES / 1000} kB`);
  return Buffer.from(url.split(",")[1], "base64");
}

async function screenshot(browser, { page: path, dark, size = WIDE, who = OWNER, part, steps }) {
  const context = await browser.newContext({
    ...size,
    baseURL: base,
    colorScheme: dark ? "dark" : "light",
  });
  const api = context.request;
  await api.post("/api/v1/auth/login", { data: { email: who, password: PASSWORD } });
  const page = await context.newPage();
  await page.goto(await addressOf(api, path));
  await settled(page);
  await steps?.({ page, api });
  await settled(page);
  const png = await (part ? page.locator(part).first() : page).screenshot();
  await context.close();
  return png;
}

/** Puts ids in the place of names. */
async function addressOf(api, path) {
  const get = async (at) => (await api.get(`/api/v1${at}`)).json();
  const [, open, name, item, rest] =
    path.match(/([{[])(.+?)[}\]](?:\/([\w.-]+\.?[\w-]*)(\?.*)?$)?/) ?? [];
  if (!name) return path;
  const kind = open === "{" ? "projects" : "datasets";
  const all = await get(`/orgs/${(await get("/me")).organizations[0].id}/${kind}`);
  const found = (all.items ?? all).find((one) => one.name.startsWith(name));
  if (!found) throw new Error(`there is no "${name}" among the ${kind}`);
  if (!path.startsWith("/tasks/"))
    return path.replace(`${open}${name}`, found.id).replace(/[}\]]/, "");
  const query = { filter: {}, limit: 100 };
  const tasks = await post(api, `/projects/${found.id}/tasks/query`, query);
  const task = tasks.items.find((one) => one.item_key === item);
  if (!task) throw new Error(`there is no task about ${item}`);
  return `/tasks/${task.id}${rest ?? ""}`;
}

async function post(api, path, data) {
  const answer = await api.post(`/api/v1${path}`, { data });
  if (!answer.ok()) throw new Error(`${path} answered ${await answer.text()}`);
  return answer.json();
}

async function finished(api, job) {
  while (["queued", "running"].includes(job.state)) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    job = await (await api.get(`/api/v1/jobs/${job.id}`)).json();
  }
  if (job.state !== "succeeded") throw new Error(`a job failed: ${job.error}`);
}

/** Exports the finished labels of a project, and returns the file. */
async function exported(api, project, format) {
  const id = (await addressOf(api, `/projects/${project}`)).split("/").at(-1);
  const made = await post(api, `/projects/${id}/exports`, { name: "Labels", format });
  await finished(api, made.job);
  return (await api.get(`/api/v1/exports/${made.id}/download`)).body();
}

/**
 * Makes a project in which people finished 300 photos, and an invented model that is right on about
 * 94 of 100 answered all. Returns its id.
 */
async function measureModel(api) {
  const id = (await addressOf(api, "/projects/{Aerial}")).split("/").at(-1);
  const { org_id, label_schema } = await (await api.get(`/api/v1/projects/${id}`)).json();
  const dataset_id = (await addressOf(api, "/datasets/[Aerial]")).split("/").at(-1);
  const project = await post(api, `/orgs/${org_id}/projects`, {
    name: "First pass over aerial photos",
    modality: "image",
    dataset_id,
    label_schema,
  });
  const [batch] = await (await api.get(`/api/v1/projects/${project.id}/batches`)).json();
  await finished(api, batch.job);

  const read = { filter: { states: ["done"] }, limit: 500 };
  const known = await post(api, `/projects/${id}/tasks/read`, read);
  const [question] = label_schema.questions;
  const answers = known.items.map(({ item_key: key, labels }, i) => {
    const right = labels[0].data.value;
    const other = question.options.find((option) => option.id !== right).id;
    // Spread evenly, and the same every time.
    const confidence = 1 - 0.6 * (((i * 61) % 100) / 100) ** 2;
    const isRight = ((i * 37) % 100) / 100 < confidence ** 0.4;
    return { key, right, given: isRight ? right : other, confidence };
  });
  const send = async (rows, use_as, origin) => {
    const text = rows
      .map(({ key, value, confidence }) => {
        const label = { class_id: question.id, kind: "answer", data: { value }, confidence };
        return JSON.stringify({ key, labels: [label] });
      })
      .join("\n");
    const files = [{ name: "labels.jsonl", size: Buffer.byteLength(text) }];
    const [{ url, uri, headers }] = await post(api, `/datasets/${dataset_id}/uploads`, { files });
    await api.put(url, { headers, data: Buffer.from(text) });
    const body = { uri, format: "openannotate", use_as, origin };
    await finished(api, await post(api, `/projects/${project.id}/label-imports`, body));
  };
  const people = answers.slice(0, 300).map(({ key, right }) => ({ key, value: right }));
  await send(people, "final", "people");
  const model = answers.map(({ key, given, confidence }) => ({ key, value: given, confidence }));
  await send(model, "suggestions", "Invented model");
  return project.id;
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !PICTURES.some((p) => p.name === name));
if (unknown.length) throw new Error(`There is no picture called ${unknown.join(" or ")}`);

mkdirSync(DOCS, { recursive: true });
const { base, stop } = await installation();
let browser;
try {
  browser = await chromium.launch({ channel: "chromium" });
  for (const picture of PICTURES.filter((p) => !wanted.length || wanted.includes(p.name))) {
    const { name, phones, folder = DOCS } = picture;
    try {
      const pngs = [];
      for (const one of phones?.map((phone) => ({ ...phone, size: PHONE })) ?? [picture])
        pngs.push(await screenshot(browser, one));
      writeFileSync(join(folder, `${name}.webp`), await asWebp(browser, pngs));
    } catch (error) {
      throw new Error(`The picture ${name} could not be taken: ${error.message}`);
    }
    console.log(name);
  }
} finally {
  await browser?.close();
  await stop();
}
