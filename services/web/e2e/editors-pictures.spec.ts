/** Labels on photos and video, drawn with the mouse, and what the server makes of them. */

import type { components } from "../src/api/schema";
import { measure } from "../src/editor/canvas/mask";
import type { Track } from "../src/editor/types";
import { shapeAt } from "../src/editor/video/tracks";
import {
  type Box,
  drag,
  drawnOn,
  expect,
  expectClose,
  instructionsOn,
  type Label,
  type Point,
  type Project,
  pictureOn,
  stored,
  take,
  test,
  type Workspace,
} from "./world";

type Schemas = components["schemas"];

test("a box is stored where it was drawn on the photo, also after a corner was moved up close", async ({
  world,
}) => {
  const project = await world.sample("street");
  const { owner } = world;
  const { page } = owner;
  // A photo without suggestions, so everything on it was drawn here.
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  await take(page, task);
  const boxes = async () => (await stored(owner, task)) as (Label & { data: Box })[];

  // The car at the lower left.
  await page.keyboard.press("1");
  let at = await pictureOn(page);
  const { item } = await owner.api.call<Workspace>("GET", `/tasks/${task.id}`);
  const [[left, top], [right, bottom]] = [at([0, 0]), at([item.width!, item.height!])];
  const photo = { x: left, y: top, w: right - left, h: bottom - top };
  expectClose(await drawnOn(page, "picture"), photo, 1);
  await drag(page, at([106, 399]), at([212, 474]));
  const [drawn, ...others] = await boxes();
  expect(others).toEqual([]);
  expect(drawn).toMatchObject({ class_id: "car", kind: "bbox", source: "human" });
  expectClose(drawn!.data, { x: 106, y: 399, w: 106, h: 75 }, 1.5);

  // Up close, one pixel of the screen is less than one of the photo. Safari and Firefox know the
  // mouse only in whole pixels, so the corner is where the label has it.
  const { x, y, w, h } = drawn!.data;
  const corner: Point = [x + w, y + h];
  await page.mouse.move(...at(corner));
  for (let i = 0; i < 6; i++) {
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -40);
    await page.keyboard.up("Control");
  }
  at = await pictureOn(page);
  expect(at([1, 0])[0] - at([0, 0])[0]).toBeGreaterThan(2);
  await drag(page, at(corner), at([200, 460]));
  const [moved] = await boxes();
  expect(moved!.id).toBe(drawn!.id);
  expectClose(moved!.data, { x: 106, y: 399, w: 94, h: 61 }, 0.75);

  await page.keyboard.press("ControlOrMeta+z");
  expect((await boxes()).map((l) => l.data)).toEqual([drawn!.data]);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await boxes()).toEqual([]);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  expect((await boxes()).map((l) => [l.id, l.data])).toEqual([[drawn!.id, moved!.data]]);
});

test("a painted mask covers what the brush went over, and nothing else", async ({ world }) => {
  const project = await world.sample("street");
  const { owner } = world;
  const { page } = owner;
  const task = (await world.open(project)).find((t) => t.item_key === "boat-on-the-beach.jpg")!;
  await take(page, task);
  await page.getByRole("button", { name: "Remove all" }).click();
  await page.keyboard.press("5"); // boats get a mask, which chooses the brush
  await expect(page.getByRole("button", { name: "Brush" })).toHaveAttribute("aria-pressed", "true");

  const at = await pictureOn(page);
  const BRUSH = 24; // pixels of the screen
  const [x, y] = at([500, 300]);
  const [w, h] = [160, 96];
  const rows = Array.from({ length: 1 + h / 8 }, (_, i) => y + i * 8);
  const way = rows.flatMap((row, i): Point[] =>
    i % 2
      ? [
          [x + w, row],
          [x, row],
        ]
      : [
          [x, row],
          [x + w, row],
        ],
  );
  await drag(page, way[0]!, ...way.slice(1));

  const labels = await stored(owner, task);
  expect(labels).toMatchObject([{ class_id: "boat", kind: "mask", source: "human" }]);
  const { area, bounds } = measure(labels[0]!.data as Schemas["Mask"]);
  const scale = at([1, 0])[0] - at([0, 0])[0];
  const [r, wide, high] = [BRUSH / 2, w + BRUSH, h + BRUSH].map((v) => v / scale) as [
    number,
    number,
    number,
  ];
  const painted = { x0: 500 - r, y0: 300 - r, x1: 500 - r + wide, y1: 300 - r + high };
  expectClose(bounds, painted, 2);
  const round = (4 - Math.PI) * r * r; // the brush leaves the corners round
  expect(area / (wide * high - round)).toBeGreaterThan(0.97);
  expect(area / (wide * high - round)).toBeLessThan(1.03);
});

test("a crowd, flags one label after the other and an absent class need only keys", async ({
  world,
}) => {
  await world.sample("street");
  const { owner, orgId } = world;
  const { page, api } = owner;
  const [photos] = await api.call<{ id: string }[]>("GET", `/orgs/${orgId}/datasets`);
  const flag = (id: string, name: string) => ({ id, name, type: "boolean", default: false });
  const names = ["person", "dog", "ship"];
  const project = await api.call<Project>("POST", `/orgs/${orgId}/projects`, {
    name: "Benchmark",
    modality: "image",
    dataset_id: photos!.id,
    label_schema: {
      classes: names.map((name) => ({
        id: name,
        name,
        color: "#D55E00",
        kinds: ["bbox"],
        beyond_edges: name === "person",
        attributes: [flag("crowd", "Crowd"), flag("occluded", "Partly hidden")],
      })),
      questions: [
        {
          id: "absent",
          title: "Not in the picture",
          type: "multiselect",
          options: names.map((name) => ({ id: name, name })),
        },
      ],
    },
  });
  await expect.poll(async () => (await world.open(project)).length).toBeGreaterThan(0);
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  await take(page, task);

  const at = await pictureOn(page);
  await page.keyboard.press("1");
  await drag(page, at([-40, 100]), at([100, 300]));
  await page.keyboard.press("g");
  await page.keyboard.press("2");
  await drag(page, at([300, 100]), at([400, 200]));

  // It starts with the dog, which was drawn last, and goes on with the person.
  await page.keyboard.press("a");
  const card = page.getByRole("group", { name: "One label after the other" });
  await expect(card).toContainText("dog 1");
  await page.keyboard.press("2");
  await page.keyboard.press("Tab");
  await expect(card).toContainText("person 1");
  await expect(card.getByRole("button", { name: "Crowd" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Tab");
  await expect(card).toBeHidden();

  await page.keyboard.press("c");
  await page.keyboard.type("ship");
  await page.keyboard.press("Shift+Enter");
  await expect(page.getByText("not here", { exact: true })).toBeVisible();

  const labels = await stored(owner, task);
  const of = (id: string) => labels.find((l) => l.class_id === id)!;
  expect(of("person").attributes).toEqual({ crowd: true, occluded: false });
  expect(of("dog").attributes).toEqual({ crowd: false, occluded: true });
  expect(of("absent").data).toMatchObject({ value: ["ship"] });
  expectClose(of("person").data as Box, { x: -40, y: 100, w: 140, h: 200 }, 2);
});

test("a frame around a boat finds its outline", async ({ world }) => {
  const { owner } = world;
  const { page, api } = owner;
  const models = await api.call<Schemas["BrowserModel"][]>("GET", "/browser-models");
  test.skip(
    !models.some((m) => m.config.task === "segment"),
    "This server has no model for it. `openannotate-server fetch-models` gets one.",
  );
  test.slow(); // without a graphics card the model takes its time
  const project = await world.sample("street");
  const task = (await world.open(project)).find((t) => t.item_key === "boat-on-the-beach.jpg")!;
  await take(page, task);
  // The example has a mask of the boat already, which says what the click should find.
  const known = (await stored(owner, task)).find((l) => l.class_id === "boat")!;
  const { area, bounds } = measure(known.data as Schemas["Mask"]);
  await page.getByRole("button", { name: "Remove all" }).click();

  await page.keyboard.press("5");
  await page.getByRole("button", { name: "Smart select" }).click();
  const at = await pictureOn(page);
  // A click may mean a part of it, such as its sign. A frame around it means the boat.
  await drag(page, at([bounds.x0 - 5, bounds.y0 - 5]), at([bounds.x1 + 5, bounds.y1 + 5]));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Boat 1", exact: true })).toBeVisible({
    timeout: 90_000,
  });

  const labels = await stored(owner, task);
  expect(labels).toMatchObject([{ class_id: "boat", kind: "mask" }]);
  const found = measure(labels[0]!.data as Schemas["Mask"]);
  expectClose(found.bounds, bounds, 0.05 * (bounds.x1 - bounds.x0));
  expect(Math.abs(found.area / area - 1)).toBeLessThan(0.1);
});

test("a box moves evenly from keyframe to keyframe", async ({ world }) => {
  const project = await world.sample("crossing");
  const { owner } = world;
  const { page } = owner;
  await page.addInitScript(() => localStorage.setItem("oa-follow", "no"));
  const task = (await world.open(project)).find((t) => t.item_key === "crosswalk.mp4");
  await take(page, task!);
  await page.getByRole("button", { name: "Remove all" }).click();
  const frame = page.getByTitle("Go to a frame (G)");
  await expect(frame).toHaveText("0");

  // Frame by frame, there and back.
  for (const number of ["1", "2", "3"]) {
    await page.keyboard.press("ArrowRight");
    await expect(frame).toHaveText(number);
  }
  await page.keyboard.press("ArrowLeft");
  await expect(frame).toHaveText("2");

  await page.keyboard.press("1");
  const at = await pictureOn(page);
  const start = { x: 40, y: 200, w: 120, h: 80 };
  await drag(page, at([40, 200]), at([160, 280]));
  const middleOf = ({ x, y, w, h }: Box): Point => [x + w / 2, y + h / 2];
  const from = middleOf(await drawnOn(page, "labels"));
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await expect(frame).toHaveText("22");
  await drag(page, at([100, 240]), at([340, 180]));
  const to = middleOf(await drawnOn(page, "labels"));

  const labels = await stored(owner, task!);
  expect(labels).toMatchObject([{ class_id: "vehicle", kind: "bbox", source: "human" }]);
  const { keyframes, end_frame } = labels[0]!.data as Schemas["Track"];
  expect(keyframes.map((k) => k.frame)).toEqual([2, 22]);
  expect(end_frame ?? null).toBeNull();
  expectClose(keyframes[0]!.shape as Box, start, 1.5);
  expectClose(keyframes[1]!.shape as Box, { ...start, x: 280, y: 140 }, 1.5);

  await page.keyboard.press("Shift+ArrowLeft");
  await expect(frame).toHaveText("12");
  const [x, y] = middleOf(await drawnOn(page, "labels"));
  expectClose([x, y], [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], 1.5);
  expectClose([x, y], at([220, 210]), 1.5);
});

test("a box stays on its car, and one step back takes all of it away", async ({ world }) => {
  const { owner } = world;
  const { page, api } = owner;
  const models = await api.call<Schemas["BrowserModel"][]>("GET", "/browser-models");
  test.skip(
    !models.some((m) => m.config.task === "follow"),
    "This server has no model for it. `openannotate-server fetch-models` gets one.",
  );
  test.slow(); // without a graphics card the model takes its time
  const project = await world.sample("crossing");
  const task = (await world.open(project)).find((t) => t.item_key === "crosswalk.mp4")!;
  await take(page, task);
  // The example has boxes already, which say where things go. The largest one is a car.
  const known = (await stored(owner, task)).map((l) => l.data as Track);
  const boxAt = (track: Track, frame: number) => shapeAt(track, frame) as Box | null;
  const size = (track: Track) => {
    const [start, end] = [boxAt(track, 250), boxAt(track, 320)];
    return start && end ? start.w * start.h : 0;
  };
  const car = known.toSorted((a, b) => size(b) - size(a))[0]!;
  await page.getByRole("button", { name: "Remove all" }).click();
  await expect(page.getByRole("switch", { name: "Follow what I draw" })).toBeChecked();

  await page.keyboard.press("g");
  await page.keyboard.type("250");
  await page.keyboard.press("Enter");
  await expect(page.getByTitle("Go to a frame (G)")).toHaveText("250");
  await page.keyboard.press("1");
  const at = await pictureOn(page);
  const { x, y, w, h } = boxAt(car, 250)!;
  await drag(page, at([x, y]), at([x + w, y + h]));
  const following = page.getByRole("button", { name: /^Stop, and keep what was followed/ });
  await expect(following).toBeVisible();
  await expect(following).toBeHidden({ timeout: 90_000 });

  const [label, ...others] = await stored(owner, task);
  expect(others).toEqual([]);
  const track = label!.data as Track;
  expect(track.keyframes.filter((k) => !k.computed).map((k) => k.frame)).toEqual([250]);
  expectClose(boxAt(track, 320)!, boxAt(car, 320)!, 0.15 * w);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await stored(owner, task)).length).toBe(0);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(async () => (await stored(owner, task))[0]?.data).toEqual(track);
});

test("what is on the screen becomes an example that everybody sees before they go on", async ({
  world,
}) => {
  const project = await world.sample("street");
  const { page } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  await take(page, task);
  await page.keyboard.press("1");
  const at = await pictureOn(page);
  await drag(page, at([106, 399]), at([212, 474]));
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Add to the instructions" }).click();
  await page.getByLabel("What does it show?").fill("the box ends where the car does");
  await page.getByRole("button", { name: "Add the example" }).click();
  await expect(page.getByText("It is in the instructions now")).toBeVisible();

  const lena = await world.person("Lena", "annotator", project);
  await lena.page.goto(`/projects/${project.id}/label`);
  const example = instructionsOn(lena.page).getByRole("button", {
    name: "Show it larger: Right: the box ends where the car does",
  });
  const [width, height] = await example.locator("img").evaluate(async (img: HTMLImageElement) => {
    img.loading = "eager";
    await img.decode();
    return [img.naturalWidth, img.naturalHeight] as const;
  });
  // The whole photo was on the screen, and the room around it is left out.
  const { item } = await world.owner.api.call<Workspace>("GET", `/tasks/${task.id}`);
  expect(width / height).toBeCloseTo(item.width! / item.height!, 1);
});

test("instructions come before the work once, and after that they stay open beside it", async ({
  world,
}) => {
  const project = await world.sample("street");
  const lena = await world.person("Lena", "annotator", project);
  const { page } = lena;
  await page.goto(`/projects/${project.id}/label`);
  const start = page
    .getByRole("dialog", { name: "Instructions" })
    .getByRole("button", { name: "Start labeling" });
  await start.click();
  await expect(instructionsOn(page)).toBeHidden();
  await page.keyboard.press("Shift+I");
  await expect(page.getByRole("region", { name: "Instructions" })).toBeVisible();
  await expect(start).toBeHidden();
  // Nothing lies over the classes: this click would fail if something did.
  await page.getByRole("button", { name: /^Bus/ }).first().click();
  await expect(instructionsOn(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(instructionsOn(page)).toBeHidden();
});
