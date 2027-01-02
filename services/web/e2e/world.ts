/** What the tests share: an organization of their own, the people in it, and a watchful browser. */
import { writeFile } from "node:fs/promises";
import {
  type APIRequestContext,
  type Browser,
  test as base,
  expect,
  type Page,
} from "@playwright/test";
import type { components } from "../src/api/schema";
import { translator } from "./translator";

export { expect, type Page };

type Schemas = components["schemas"];
export type Task = Schemas["TaskRow"];
export type Workspace = Schemas["Workspace"];
export type Project = Schemas["ProjectDetail"];
export type Label = Workspace["annotations"][number];
export type Point = [x: number, y: number];
export type Box = Schemas["BBox"];
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export const OWNER = { email: "ada@example.com", password: "correct horse battery" };
/** Where the first test leaves the sign-in of the first account. */
export const SIGNED_IN = "test-results/owner.json";

/** The API, as the person who is signed in. Anything but success fails the test. */
export class Api {
  constructor(private readonly request: APIRequestContext) {}

  async call<T = unknown>(method: Method, path: string, data?: unknown): Promise<T> {
    const response = await this.request.fetch(`/api/v1${path}`, { method, data });
    const body = await response.text();
    if (!response.ok()) throw new Error(`${method} ${path} answered ${response.status()}: ${body}`);
    return (body ? JSON.parse(body) : null) as T;
  }

  /** Waits for a job that something started. */
  async done(jobId: string): Promise<Schemas["JobOut"]> {
    for (;;) {
      const job = await this.call<Schemas["JobOut"]>("GET", `/jobs/${jobId}`);
      if (job.state === "succeeded") return job;
      if (job.state === "failed") throw new Error(`The job failed: ${job.error}`);
      await new Promise((wait) => setTimeout(wait, 200));
    }
  }

  /** Waits until all files of an organization are read. Those of examples come after other work. */
  async read(orgId: string): Promise<void> {
    const datasets = await this.call<Schemas["DatasetOut"][]>("GET", `/orgs/${orgId}/datasets`);
    for (const { id } of datasets) {
      const unread = () =>
        this.call<Schemas["Affected"]>("POST", `/datasets/${id}/items/count`, {
          state: "processing",
        });
      while ((await unread()).count) await new Promise((wait) => setTimeout(wait, 200));
    }
  }
}

export interface Person {
  page: Page;
  api: Api;
}

/** Opens a task and starts to work on it, as managers and reviewers do. Others take the next one. */
export async function take(page: Page, task: { id: string }): Promise<void> {
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("button", { name: /^(Label|Review)$/ }).click();
  await ready(page);
}

/** Takes the next task of a project, as annotators do. Returns its id. */
export async function takeNext(page: Page, project: Project): Promise<string> {
  await page.goto(`/projects/${project.id}/label`);
  await page.waitForURL(/\/tasks\//);
  await ready(page);
  return new URL(page.url()).pathname.split("/").at(-1)!;
}

/** The instructions of the project: a dialog the first time and on a phone, or beside the work. */
export const instructionsOn = (page: Page) =>
  page
    .getByRole("region", { name: "Instructions" })
    .or(page.getByRole("dialog", { name: "Instructions" }));

/** Waits for the editor and closes the instructions, which open by themselves the first time. */
export async function ready(page: Page): Promise<void> {
  const submit = page.getByRole("button", { name: /^(Submit|Accept|\d+ more message)/ });
  const sheet = instructionsOn(page);
  await expect(submit.or(sheet).first()).toBeVisible();
  await sheet.waitFor({ timeout: 1_000 }).catch(() => {});
  if (await sheet.isVisible()) await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(submit).toBeVisible();
}

/** Where words of a text stand on the screen, to click on them as people do. */
export async function placeOf(page: Page, words: string): Promise<[number, number]> {
  await page.locator("[data-text]").first().waitFor();
  return page.evaluate((words) => {
    const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const start = node.nodeValue!.indexOf(words);
      if (start < 0 || !node.parentElement!.closest("[data-text]")) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + words.length);
      const { x, y, width, height } = range.getBoundingClientRect();
      return [x + width / 2, y + height / 2] as [number, number];
    }
    throw new Error(`“${words}” is not on the page`);
  }, words);
}

/** Waits until the editor says that everything is saved. */
export async function saved(page: Page): Promise<void> {
  await expect(page.locator("[data-save]")).toHaveAttribute("data-save", "saved");
}

/** What the server has of the labels of a task, once the editor says that everything is saved. */
export async function stored({ page, api }: Person, task: { id: string }): Promise<Label[]> {
  await saved(page);
  return (await api.call<Workspace>("GET", `/tasks/${task.id}`)).annotations;
}

/** Drags the mouse along points of the screen, slowly enough for the page to see the way. */
export async function drag(page: Page, from: Point, ...way: Point[]): Promise<void> {
  await page.mouse.move(...from);
  await page.mouse.down();
  for (const point of way) await page.mouse.move(...point, { steps: 5 });
  await page.mouse.up();
}

/** Waits until a picture is shown and stands still. Returns where its points are on the screen. */
export async function pictureOn(page: Page): Promise<(point: Point) => Point> {
  const [left, top, scale] = await page
    .getByRole("application", { name: /^Picture/ })
    .evaluate(async (host) => {
      const picture = host.querySelector("canvas")!;
      for (let still = 0, before = ""; still < 5; ) {
        await new Promise(requestAnimationFrame);
        const { width, height } = picture;
        const middle = picture.getContext("2d")!.getImageData(width / 2, height / 2, 1, 1);
        const now = `${host.dataset.view} ${width} ${height}`;
        still = middle.data[3] && now === before ? still + 1 : 0;
        before = now;
      }
      const [scale, x, y] = host.dataset.view!.split(" ").map(Number) as [number, number, number];
      const place = host.getBoundingClientRect();
      return [place.x + x, place.y + y, scale] as const;
    });
  return ([x, y]) => [left + x * scale, top + y * scale];
}

/** Which part of the screen is drawn on: by the picture itself, or by the labels on it. */
export async function drawnOn(page: Page, layer: "picture" | "labels"): Promise<Box> {
  const canvas = page.getByRole("application", { name: /^Picture/ }).locator("canvas");
  return canvas.nth(layer === "picture" ? 0 : 1).evaluate(async (element: HTMLCanvasElement) => {
    // What just changed is drawn with the next frame of the screen.
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    const { width, height } = element;
    const { data } = element.getContext("2d")!.getImageData(0, 0, width, height);
    let [x0, y0, x1, y1] = [width, height, 0, 0];
    for (let i = 0; i < width * height; i++) {
      if (!data[i * 4 + 3]) continue;
      const [x, y] = [i % width, Math.floor(i / width)];
      [x0, y0, x1, y1] = [
        Math.min(x0, x),
        Math.min(y0, y),
        Math.max(x1, x + 1),
        Math.max(y1, y + 1),
      ];
    }
    const place = element.getBoundingClientRect();
    const ratio = width / place.width;
    return {
      x: place.x + x0 / ratio,
      y: place.y + y0 / ratio,
      w: (x1 - x0) / ratio,
      h: (y1 - y0) / ratio,
    };
  });
}

/** Checks numbers one by one, each with the same slack. */
export function expectClose<T extends object>(actual: T, wanted: Partial<T>, slack: number): void {
  for (const [key, value] of Object.entries(wanted)) {
    const off = Math.abs((actual as Record<string, number>)[key]! - (value as number));
    expect(off, `${key} of ${JSON.stringify(actual)}, not ${value}`).toBeLessThanOrEqual(slack);
  }
}

export class World {
  constructor(
    readonly orgId: string,
    readonly owner: Person,
    private readonly browser: Browser,
    private readonly watch: (page: Page) => void,
  ) {}

  /** Adds an example project, with items and suggestions, but without hidden checks of people. */
  async sample(id: string, rules: Partial<Project["workflow"]> = {}): Promise<Project> {
    const { api } = this.owner;
    const job = await api.call<Schemas["JobOut"]>("POST", `/orgs/${this.orgId}/samples`, {
      sample_ids: [id],
    });
    const { result } = await api.done(job.id);
    const added = (result!.projects as Record<string, string>)[id];
    const { workflow } = await api.call<Project>("GET", `/projects/${added}`);
    const project = await api.call<Project>("PATCH", `/projects/${added}`, {
      workflow: { ...workflow, gold_percent: 0, ...rules },
    });
    await this.settled(); // a new number of people for each item reaches the tasks in a job
    await api.read(this.orgId);
    return project;
  }

  /** Waits for all jobs of the organization. */
  async settled(): Promise<void> {
    const { api } = this.owner;
    const jobs = await api.call<Schemas["JobPage"]>("GET", `/orgs/${this.orgId}/jobs`);
    for (const { id } of jobs.items) await api.done(id);
  }

  /** The tasks of a project that wait for somebody. */
  async open(project: Project): Promise<Task[]> {
    const { items } = await this.owner.api.call<Schemas["Page_TaskRow_"]>(
      "POST",
      `/projects/${project.id}/tasks/query`,
      { limit: 100, filter: { states: ["todo"] } },
    );
    return items.filter((task) => !task.is_gold);
  }

  /** Exports what people submitted, and hands the downloaded file to `read`. */
  async exported<T>(project: Project, format: string, read: (path: string) => T): Promise<T> {
    const { page, api } = this.owner;
    const { id, job } = await api.call<Schemas["ExportOut"]>(
      "POST",
      `/projects/${project.id}/exports`,
      { name: "Labels", format, options: { states: ["review", "done"] } },
    );
    await api.done(job!.id);
    const file = await page.request.get(`/api/v1/exports/${id}/download`);
    const path = test.info().outputPath("export");
    await writeFile(path, await file.body());
    return read(path);
  }

  /** The owner again, on a phone. */
  async phone(): Promise<Person> {
    const context = await this.browser.newContext({
      storageState: SIGNED_IN,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await context.addInitScript((id) => localStorage.setItem("oa-org", id), this.orgId);
    const page = await context.newPage();
    this.watch(page);
    return { page, api: new Api(context.request) };
  }

  /** Invites somebody, who accepts in a browser of their own. */
  async person(name: string, role: string, project?: Project): Promise<Person> {
    const email = `${name.toLowerCase()}-${this.orgId.slice(-12)}@example.com`;
    const [invitation] = await this.owner.api.call<Schemas["InvitationOut"][]>(
      "POST",
      `/orgs/${this.orgId}/invitations`,
      { emails: [email], role, project_ids: project ? [project.id] : [] },
    );
    const context = await this.browser.newContext();
    const api = new Api(context.request);
    const token = invitation!.link!.split("/").at(-1);
    await api.call("POST", `/invitations/${token}/accept`, { name, password: "a long password" });
    const page = await context.newPage();
    this.watch(page);
    return { page, api };
  }
}

interface Fixtures {
  /** Answers that a test expects to be refused, such as "409 PUT". */
  refusals: string[];
  /** Whether everybody lets their browser translate the pages. */
  translated: boolean;
  world: World;
}

/** Every test gets an organization of its own, so they can run at the same time. */
export const test = base.extend<Fixtures>({
  refusals: [[], { option: true }],
  translated: [false, { option: true }],

  world: async ({ browser, refusals, translated }, use, info) => {
    const wrong: string[] = [];
    const watch = (page: Page) => {
      if (translated) void page.addInitScript(translator);
      page.on("pageerror", (error) => wrong.push(`${error.stack ?? error}`));
      page.on("console", (message) => {
        // The browser repeats every refused request here, without saying which one it was, and says
        // that a header does nothing without HTTPS.
        const noise = /^(Failed to load resource|The Cross-Origin-Opener-Policy header)/;
        if (message.type() === "error" && !noise.test(message.text())) wrong.push(message.text());
      });
      page.on("response", (response) => {
        const what = `${response.status()} ${response.request().method()}`;
        if (response.status() >= 400 && !refusals.includes(what))
          wrong.push(`${what} ${response.url()}`);
      });
    };
    const context = await browser.newContext({
      storageState: SIGNED_IN,
      timezoneId: "America/New_York", // the day begins hours after that of the server
    });
    const api = new Api(context.request);
    const org = await api.call<{ id: string }>("POST", "/orgs", { name: info.title.slice(0, 60) });
    await context.addInitScript((id) => localStorage.setItem("oa-org", id), org.id);
    const page = await context.newPage();
    watch(page);
    await use(new World(org.id, { page, api }, browser, watch));
    // Pages that stay open go on drawing and playing, which slows down the tests after this one.
    await Promise.all(browser.contexts().map((opened) => opened.close()));
    expect(wrong, "errors that people would have run into").toEqual([]);
  },
});
