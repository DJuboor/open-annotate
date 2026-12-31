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
  expect(head).toEqual(["item", "channels", "class", "start", "end", "text"]);
  expect(events).toHaveLength(SHAKES.length);
  for (const [n, [item, , name, ...times]] of events.entries()) {
    expect([item, name]).toEqual(["machine.csv", "Running"]);
    // Dates as in the file, which says no time zone.
    const [start, end] = times.slice(0, 2).map((t) => (Date.parse(`${t}Z`) - START) / 1000);
    expect(Math.abs(start! - SHAKES[n]!), `start of ${n}: ${start}`).toBeLessThan(0.2);
    expect(Math.abs(end! - SHAKES[n]! - LONG), `end of ${n}: ${end}`).toBeLessThan(0.2);
  }
});
