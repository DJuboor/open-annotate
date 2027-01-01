import { execFileSync } from "node:child_process";
import { drag, expect, type Project, ready, saved, test, type Workspace } from "./world";

const RATE = 50;
/** When the machine shakes, in seconds: always in the same way, but not equally strong. */
const SHAKES = [2, 5.3, 9.1, 12.4, 17, 20.5, 24.2, 29, 33.3, 36.6];
const LONG = 1.2;
const START = Date.UTC(2026, 2, 3, 8);

/** Two channels for 40 seconds, with a date in every row. */
function recording(): string {
  let seed = 7;
  const noise = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647 - 0.5;
  };
  const rows = Array.from({ length: 40 * RATE }, (_, i) => {
    const at = i / RATE;
    const n = SHAKES.findIndex((s) => at >= s && at < s + LONG);
    const part = n < 0 ? 0 : (at - SHAKES[n]!) / LONG;
    const strength = n < 0 ? 0 : (1 + (n % 3) / 10) * Math.sin(Math.PI * part);
    const shake = strength * Math.sin(2 * Math.PI * (2 + 4 * part) * part);
    const date = new Date(START + at * 1000).toISOString().replace("Z", "");
    return `${date},${(shake + 0.08 * noise()).toFixed(4)},${(20 + 0.1 * noise()).toFixed(3)}`;
  });
  return `time,vibration (g),temperature (°C)\n${rows.join("\n")}\n`;
}

test("one stretch of a recording is marked, and everything like it is found and exported", async ({
  world,
}) => {
  const { page, api } = world.owner;
  const press = (name: string | RegExp) => page.getByRole("button", { name, exact: true }).click();
  await page.goto("/projects/new");
  const chooser = page.waitForEvent("filechooser");
  await press("Choose files");
  const buffer = Buffer.from(recording());
  await (await chooser).setFiles({ name: "machine.csv", mimeType: "text/csv", buffer });
  await expect(page.getByText("1 time series").first()).toBeVisible();
  await press("Use this recording");
  await press("Continue");
  await page.getByRole("radio", { name: /Activities from sensors/ }).click();
  await press("Continue");
  await press("Create project");
  await page.getByRole("link", { name: "Label", exact: true }).click();
  await page.waitForURL(/\/tasks\//);
  await ready(page);

  // The whole recording is in view, so a place on the screen says a time.
  const lanes = page.getByRole("application", { name: /^Channels/ });
  await expect(lanes.getByText("vibration")).toBeVisible();
  const box = (await lanes.boundingBox())!;
  const names = (await lanes.locator("[data-gutter]").first().boundingBox())!.width;
  const place = (at: number) => box.x + names + (at / 40) * (box.width - names);
  const height = box.y + box.height / 3;
  await page.keyboard.press("2"); // Running
  await drag(page, [place(SHAKES[0]!), height], [place(SHAKES[0]! + LONG), height]);
  await page.keyboard.press("Shift+J");
  await expect(page.getByText("9 more look like this one")).toBeVisible();
  await page.keyboard.press("Enter");
  await saved(page);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const { annotations, project: its } = await api.call<Workspace>("GET", `/tasks/${id}`);
  expect(annotations).toHaveLength(SHAKES.length);
  await press("Submit");
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();

  const project = await api.call<Project>("GET", `/projects/${its.id}`);
  const table = await world.exported(project, "events", (archive) =>
    execFileSync("unzip", ["-p", archive, "events.csv"], { encoding: "utf8" }),
  );
  const [head, ...events] = table
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(","));
  expect(head).toEqual(["item", "channels", "class", "start", "end", "text", "time_of_day"]);
  expect(events).toHaveLength(SHAKES.length);
  for (const [n, [item, , name, ...times]] of events.entries()) {
    expect([item, name]).toEqual(["machine.csv", "Running"]);
    // Dates as in the file, which says no time zone.
    const [start, end] = times.slice(0, 2).map((t) => (Date.parse(`${t}Z`) - START) / 1000);
    expect(Math.abs(start! - SHAKES[n]!), `start of ${n}: ${start}`).toBeLessThan(0.2);
    expect(Math.abs(end! - SHAKES[n]! - LONG), `end of ${n}: ${end}`).toBeLessThan(0.2);
  }
});

/** An EDF file that began at 22:47: four electrodes for five minutes, with 64 samples a second. */
function night(): Buffer {
  const [names, seconds, rate] = [["F4", "M1", "E1", "M2"], 300, 64];
  const text = (value: string | number, width: number) => String(value).padEnd(width);
  const each = (value: string | number, width: number) =>
    names.map(() => text(value, width)).join("");
  const header = [
    ...[text(0, 8), text("", 160), "01.01.85", "22.47.00", text(256 * 5, 8), text("", 44)],
    ...[text(seconds, 8), text(1, 8), text(4, 4), names.map((n) => text(n, 16)).join("")],
    ...[each("", 80), each("uV", 8), each(-200, 8), each(200, 8), each(-2000, 8), each(2000, 8)],
    ...[each("", 80), each(rate, 8), each("", 32)],
  ].join("");
  const samples = Int16Array.from({ length: seconds * rate * 4 }, (_, i) => {
    const second = Math.floor(i / (rate * 4));
    const channel = Math.floor(i / rate) % 4;
    const at = second + (i % rate) / rate;
    return 400 * Math.sin(2 * Math.PI * (1 + channel) * at) + 900; // far from zero, as amplifiers are
  });
  return Buffer.concat([Buffer.from(header, "latin1"), Buffer.from(samples.buffer)]);
}

test("a night is scored in half minutes, with what happens in between", async ({ world }) => {
  const { page, api } = world.owner;
  const press = (name: string | RegExp) => page.getByRole("button", { name, exact: true }).click();
  await page.goto("/projects/new");
  const chooser = page.waitForEvent("filechooser");
  await press("Choose files");
  const mimeType = "application/octet-stream";
  await (await chooser).setFiles({ name: "night.edf", mimeType, buffer: night() });
  await expect(page.getByText("1 time series").first()).toBeVisible();
  await press("Continue");
  await page.getByRole("radio", { name: /Sleep study/ }).click();
  await press("Continue");
  await press("Create project");
  await page.getByRole("link", { name: "Label", exact: true }).click();
  await page.waitForURL(/\/tasks\//);
  await ready(page);

  // The electrodes of the file as a sleep lab looks at them, and the time on its clock.
  const lanes = page.getByRole("application", { name: /^Channels/ });
  await expect(lanes.getByText("Frontal EEG")).toBeVisible();
  await expect(lanes.getByText("F4 − M1")).toBeVisible();
  await expect(page.getByText(/^Not in this recording: Central EEG/)).toBeVisible();
  await expect(page.getByText("22:47:00.00 to 22:47:30.00")).toBeVisible();

  const box = (await lanes.boundingBox())!;
  const names = (await lanes.locator("[data-gutter]").first().boundingBox())!.width;
  const over = (share: number) =>
    page.mouse.move(box.x + names + share * (box.width - names), box.y + box.height / 2);
  await page.keyboard.press("1");
  await page.keyboard.press("2");
  await over(0.25);
  await page.keyboard.press("6"); // an arousal begins
  await over(0.5);
  await page.keyboard.press("6");
  await page.keyboard.press("3");
  await expect(page.getByText("7 parts without a label")).toBeVisible();
  await saved(page);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const { annotations, project } = await api.call<Workspace>("GET", `/tasks/${id}`);
  expect(annotations.map((a) => a.class_id)).toEqual(["wake", "n1", "arousal", "n2"]);

  await press("Submit");
  await press("Submit anyway");
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
  const read = (file: string) => (archive: string) =>
    execFileSync("unzip", ["-p", archive, file], { encoding: "utf8" }).trim().split(/\r?\n/);
  const its = await api.call<Project>("GET", `/projects/${project.id}`);
  const stages = await world.exported(its, "parts", read("stages/night.csv"));
  expect(stages.slice(0, 5)).toEqual([
    "epoch,onset,time,stage",
    "1,0,22:47:00,W",
    "2,30,22:47:30,N1",
    "3,60,22:48:00,N2",
    "4,90,22:48:30,UNS",
  ]);
  const [, arousal] = await world.exported(its, "parts", read("events/night.csv"));
  const [onset, duration, time, name] = arousal!.split(",");
  expect([Math.round(Number(onset)), time!.slice(0, 8), name]).toEqual([68, "22:48:07", "Arousal"]);
  expect(Number(duration)).toBeCloseTo(7.5, 0);
});
