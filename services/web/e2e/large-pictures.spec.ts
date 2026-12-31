import { execFileSync } from "node:child_process";
import { drag, expect, type Project, pictureOn, ready, saved, test, type Workspace } from "./world";

const TILE = 512;
const [ACROSS, DOWN] = [34, 10]; // 17,408 pixels are more than a browser can hold
/** The one red square, as its column and row. */
const RED = [21, 5] as const;
/** Where the upper left corner is, and how large a pixel. */
const [LONGITUDE, LATITUDE, DEGREES] = [10, 50, 1e-6];

test("a mosaic from a drone is labeled like a map and opens in the right place", async ({
  world,
}) => {
  const { page, api } = world.owner;
  const press = (name: string | RegExp) => page.getByRole("button", { name, exact: true }).click();
  await page.goto("/projects/new");
  const chooser = page.waitForEvent("filechooser");
  await press("Choose files");
  const file = { name: "field.tif", mimeType: "image/tiff", buffer: mosaic() };
  await (await chooser).setFiles(file);
  await press("Continue");
  await press("Continue");
  await press("Create project");
  await page.getByRole("link", { name: "Label", exact: true }).click();
  await page.waitForURL(/\/tasks\//);
  await ready(page);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const { project: its } = await api.call<Workspace>("GET", `/tasks/${id}`);

  // The small picture leads to the red square, and there it is as sharp as in the file.
  const whole = page.getByRole("img", { name: /^The whole picture/ });
  await expect(whole).toBeVisible({ timeout: 60_000 });
  const { width, height } = (await whole.boundingBox())!;
  const [column, row] = [RED[0] + 0.5, RED[1] + 0.5];
  await whole.click({ position: { x: (column / ACROSS) * width, y: (row / DOWN) * height } });
  await expect(page.getByRole("status").filter({ hasText: /^[1-9]\d?% looked at/ })).toBeVisible();
  const at = await pictureOn(page);
  const corners = [RED, [RED[0] + 1, RED[1] + 1]].map(([x, y]) => at([x! * TILE, y! * TILE]));
  await page.keyboard.press("r");
  await drag(page, corners[0]!, corners[1]!);
  await saved(page);

  // The key goes on where nobody looked. One who has not seen everything is asked once.
  const place = () => page.locator("[data-view]").getAttribute("data-view");
  const before = await place();
  await page.keyboard.press("Shift+Y");
  await expect.poll(place).not.toBe(before);
  await press("Submit");
  await expect(page.getByText(/% of this picture was not looked at closely/)).toBeVisible();
  await press("Submit anyway");
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();

  const project = await api.call<Project>("GET", `/projects/${its.id}`);
  const found = await world.exported(project, "geojson", (archive) =>
    JSON.parse(execFileSync("unzip", ["-p", archive, "*.geojson"], { encoding: "utf8" })),
  );
  expect(found.features).toHaveLength(1);
  const ring: [number, number][] = found.features[0].geometry.coordinates[0];
  const pixels = ring.map(([x, y]) => [(x - LONGITUDE) / DEGREES, (LATITUDE - y) / DEGREES]);
  for (const [axis, first] of RED.entries()) {
    const values = pixels.map((p) => p[axis]!);
    // Four pixels of the picture are one on the screen.
    expect(Math.abs(Math.min(...values) - first * TILE)).toBeLessThan(8);
    expect(Math.abs(Math.max(...values) - (first + 1) * TILE)).toBeLessThan(8);
  }
});

/** A GeoTIFF whose squares are all the same two, so that the file is small. */
function mosaic(): Buffer {
  const green = Buffer.alloc(TILE * TILE * 3);
  for (let i = 0; i < TILE * TILE; i++) green.set([90, 120 + (i % 23), 70], i * 3);
  const red = Buffer.alloc(TILE * TILE * 3);
  for (let i = 0; i < TILE * TILE; i++) red.set([200, 40, 30], i * 3);
  const offsets = Array.from({ length: ACROSS * DOWN }, (_, i) =>
    i === RED[1] * ACROSS + RED[0] ? 8 + green.length : 8,
  );
  const [SHORT, LONG, DOUBLE] = [3, 4, 12];
  const keys = [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326];
  const tags: [tag: number, kind: number, values: number[]][] = [
    [256, LONG, [ACROSS * TILE]],
    [257, LONG, [DOWN * TILE]],
    [258, SHORT, [8, 8, 8]],
    [259, SHORT, [1]],
    [262, SHORT, [2]],
    [277, SHORT, [3]],
    [322, SHORT, [TILE]],
    [323, SHORT, [TILE]],
    [324, LONG, offsets],
    [325, LONG, offsets.map(() => green.length)],
    [33550, DOUBLE, [DEGREES, DEGREES, 0]],
    [33922, DOUBLE, [0, 0, 0, LONGITUDE, LATITUDE, 0]],
    [34735, SHORT, keys],
  ];
  const directory = Buffer.alloc(2 + tags.length * 12 + 4);
  directory.writeUInt16LE(tags.length);
  const start = 8 + green.length + red.length;
  const long: Buffer[] = [];
  let end = start + directory.length;
  for (const [n, [tag, kind, values]] of tags.entries()) {
    const all = { [SHORT]: Uint16Array, [LONG]: Uint32Array, [DOUBLE]: Float64Array }[kind]!;
    const data = Buffer.from(all.from(values).buffer);
    const at = 2 + n * 12;
    directory.writeUInt16LE(tag, at);
    directory.writeUInt16LE(kind, at + 2);
    directory.writeUInt32LE(values.length, at + 4);
    if (data.length <= 4) data.copy(directory, at + 8);
    else {
      directory.writeUInt32LE(end, at + 8);
      long.push(data);
      end += data.length;
    }
  }
  const head = Buffer.alloc(8);
  head.write("II*\0", "latin1");
  head.writeUInt32LE(start, 4);
  return Buffer.concat([head, green, red, directory, ...long]);
}
