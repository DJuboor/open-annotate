import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { measure } from "../src/editor/canvas/mask";
import type { Track } from "../src/editor/types";
import {
  drag,
  expect,
  type Point,
  type Project,
  pictureOn,
  ready,
  stored,
  test,
  type Workspace,
  type World,
} from "./world";

test("a folder of DICOM files without endings becomes one scan to label", async ({
  world,
}, info) => {
  const { page, api } = world.owner;
  const id = await scanToLabel(world, info.outputPath("patient-7"), 5);
  const slider = page.getByRole("slider", { name: "Slice" });
  await slider.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "Slice 5 of 5"); // the head is on top
  await slider.press("ArrowDown");
  await expect(slider).toHaveAttribute("aria-valuetext", "Slice 4 of 5");

  const { item } = await api.call<Workspace>("GET", `/tasks/${id}`);
  expect(item).toMatchObject({ key: "patient-7", modality: "volume", width: 32, frame_count: 5 });
  expect(JSON.stringify(item)).not.toContain("Franklin");
});

test("two outlined slices fill those between them, and lie on the scan in NIfTI", async ({
  world,
}, info) => {
  const { page, api } = world.owner;
  const id = await scanToLabel(world, info.outputPath("patient-8"), 9);
  const slider = page.getByRole("slider", { name: "Slice" });
  await page.keyboard.press("Shift+2");
  const picked = page.getByRole("button", { name: "Lung", exact: false });
  await expect(picked.first()).toBeVisible();

  // Not in the middle, so that a mirrored mask would be somewhere else.
  const around = async (x0: number, y0: number, x1: number, y1: number) => {
    const at = await pictureOn(page);
    const way: Point[] = [[x1, y0], [x1, y1], [x0, y1], [x0, y0 + 0.5]]; // biome-ignore format: a ring
    await page.keyboard.press("p");
    await drag(page, at([x0, y0]), ...way.map(at));
  };
  const goTo = async (n: number) => {
    await slider.press("Home");
    for (let i = 9; i > n; i--) await page.keyboard.press("ArrowDown");
    await expect(slider).toHaveAttribute("aria-valuetext", `Slice ${n} of 9`);
  };
  await goTo(3);
  await around(5, 17, 13, 25);
  await goTo(7);
  await around(5, 17, 13, 25);
  await page.getByRole("button", { name: "Size and slices" }).click();
  await expect(page.getByRole("definition").filter({ hasText: "3 to 7" })).toBeVisible();
  await expect(page.getByRole("definition").filter({ hasText: "2 of 5" })).toBeVisible();
  await page.keyboard.press("Escape");

  const [label] = await stored(world.owner, { id });
  const { keyframes } = label!.data as { keyframes: { frame: number; computed?: string }[] };
  expect(keyframes.filter((k) => k.computed).map((k) => k.frame)).toEqual([3, 4, 5]);

  await page.getByRole("button", { name: /^Submit/ }).click();
  await expect(page).not.toHaveURL(new RegExp(id));
  const { project } = await api.call<Workspace>("GET", `/tasks/${id}`);
  const voxels = await world.exported(project as Project, "nifti", (archive) => {
    const name = "labelsTr/patient-8.nii.gz";
    const file = gunzipSync(execFileSync("unzip", ["-p", archive, name], { maxBuffer: 1e8 }));
    return file.subarray(file.readFloatLE(108));
  });
  const marked = [...voxels].flatMap((v, i) =>
    v ? [[i % 32, Math.floor(i / 32) % 32, Math.floor(i / 1024)] as const] : [],
  );
  const range = (axis: 0 | 1 | 2) => {
    const all = marked.map((v) => v[axis]);
    return [Math.min(...all), Math.max(...all)];
  };
  expect([range(0), range(1), range(2)]).toEqual([[5, 12], [17, 24], [2, 6]]); // biome-ignore format: axes
  expect(marked).toHaveLength(8 * 8 * 5);
});

test("a series beside the labeled one shows the same place, and can be drawn in", async ({
  world,
}, info) => {
  const { page } = world.owner;
  const folder = info.outputPath("patient-9");
  await mkdir(folder, { recursive: true });
  for (const [i, name] of ["t1", "t2_flair"].entries())
    for (let n = 0; n < 5; n++) await writeFile(`${folder}/${name}${n}`, slice(n, { i, name }));
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await page.goto("/projects/new");
  const chooser = page.waitForEvent("filechooser");
  await press("Choose a folder");
  await (await chooser).setFiles(folder);
  // One of the two is labeled, so there is one task.
  await page.getByRole("button", { name: "FLAIR 1" }).click({ timeout: 30_000 });
  await expect(page.getByText("1 medical image, FLAIR")).toBeVisible();
  await press("Continue");
  await expect(page.getByRole("radio", { name: /Organs and lesions/ })).toBeVisible();
  await page.getByRole("radio", { name: /Organs and lesions/ }).click();
  await press("Continue");
  await press("Create project");
  await page.getByRole("link", { name: "Label", exact: true }).click();
  await page.waitForURL(/\/tasks\//);
  await ready(page);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;

  await expect(page.getByRole("button", { name: "Show T1 alone" })).toBeVisible();
  const at = await pictureOn(page);
  const box = (await page.getByRole("application", { name: /^Picture/ }).boundingBox())!;
  const aside = box.width / 2 + 1; // the second pane, which T1 is in
  const there = ([x, y]: Point): Point => [at([x, y])[0] + aside, at([x, y])[1]];
  await page.keyboard.press("p");
  const way: Point[] = [[21, 9], [21, 17], [13, 17], [13, 9.5]]; // biome-ignore format: a ring
  await drag(page, there([13, 9]), ...way.map(there));
  await expect.poll(async () => (await stored(world.owner, { id })).length).toBe(1);
  const [label] = await stored(world.owner, { id });
  const [drawn] = (label!.data as Track).keyframes;
  const { bounds } = measure(drawn!.shape as Parameters<typeof measure>[0]);
  expect(bounds).toEqual({ x0: 13, y0: 9, x1: 21, y1: 17 });
});

/** Makes a project from a folder of DICOM files, and starts to label. Returns the task. */
async function scanToLabel({ owner }: World, folder: string, slices: number): Promise<string> {
  const { page } = owner;
  await mkdir(folder, { recursive: true });
  for (let n = 0; n < slices; n++) await writeFile(`${folder}/IM${n}`, slice(n));
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await page.goto("/projects/new");
  const chooser = page.waitForEvent("filechooser");
  await press("Choose a folder");
  await (await chooser).setFiles(folder);
  const arrived = page.getByText(`1 medical image from ${folder.split("/").at(-1)}`);
  await expect(arrived).toBeVisible({ timeout: 30_000 });
  await press("Continue");
  await expect(page.getByRole("radio", { name: /Organs and lesions/ })).toBeChecked();
  await press("Continue");
  await press("Create project");
  await page.getByRole("link", { name: "Label", exact: true }).click();
  await page.waitForURL(/\/tasks\//);
  await ready(page);
  return new URL(page.url()).pathname.split("/").at(-1)!;
}

/** A slice of a CT with a body in it, as a DICOM file, or one of the series of an MR. */
function slice(n: number, mr?: { i: number; name: string }): Buffer {
  const side = 32;
  const values = Array.from({ length: side * side }, (_, i) =>
    Math.hypot((i % side) - 16, Math.floor(i / side) - 16) < 10 + n ? 1064 + (i % 7) : 0,
  );
  const elements: [group: number, element: number, kind: string, value: string | number[]][] = [
    [0x0008, 0x0016, "UI", "1.2.840.10008.5.1.4.1.1.2"],
    [0x0008, 0x0018, "UI", `1.2.3.${mr?.i ?? 4}.${n + 1}`],
    [0x0008, 0x0060, "CS", mr ? "MR" : "CT"],
    [0x0008, 0x103e, "LO", mr?.name ?? "body"],
    [0x0010, 0x0010, "PN", "Franklin^Rosalind"],
    [0x0020, 0x000d, "UI", "1.2.3"],
    [0x0020, 0x000e, "UI", `1.2.3.${mr?.i ?? 4}`],
    [0x0020, 0x0032, "DS", `0\\0\\${n * 5}`],
    [0x0020, 0x0037, "DS", "1\\0\\0\\0\\1\\0"],
    [0x0028, 0x0002, "US", [1]],
    [0x0028, 0x0004, "CS", "MONOCHROME2"],
    [0x0028, 0x0010, "US", [side]],
    [0x0028, 0x0011, "US", [side]],
    [0x0028, 0x0030, "DS", "1\\1"],
    [0x0028, 0x0100, "US", [16]],
    [0x0028, 0x0101, "US", [16]],
    [0x0028, 0x0102, "US", [15]],
    [0x0028, 0x0103, "US", [0]],
    [0x0028, 0x1052, "DS", "-1024"],
    [0x0028, 0x1053, "DS", "1"],
    [0x7fe0, 0x0010, "OW", values],
  ];
  const parts = elements.map(([group, element, kind, value]) => {
    const text = typeof value === "string" ? value + (value.length % 2 ? " " : "") : "";
    const content = text
      ? Buffer.from(kind === "UI" ? text.replace(" ", "\0") : text)
      : Buffer.from(Uint16Array.from(value as number[]).buffer);
    const isLong = kind === "OW";
    const head = Buffer.alloc(isLong ? 12 : 8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(element, 2);
    head.write(kind, 4);
    if (isLong) head.writeUInt32LE(content.length, 8);
    else head.writeUInt16LE(content.length, 6);
    return Buffer.concat([head, content]);
  });
  return Buffer.concat(parts);
}
