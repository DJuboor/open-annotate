/** Somebody reviews what two people said differently, and what one person marked. */
import { randomUUID } from "node:crypto";
import { expect, pictureOn, ready, saved, take, test, type Workspace } from "./world";

type Place = [x: number, y: number, w: number, h: number];

const box = (class_id: string, [x, y, w, h]: Place) => ({
  id: randomUUID(),
  class_id,
  kind: "bbox",
  data: { x, y, w, h },
});

/** A car, a thing that can be taken for one, and a person in motorway-groningen.jpg. */
const [car, thing, person]: Place[] = [
  [106, 399, 106, 75],
  [420, 330, 40, 30],
  [700, 420, 24, 60],
];

test("a reviewer is led from one difference to the next, and decides with one key", async ({
  world,
}) => {
  const project = await world.sample("street", { labels_per_item: 2 });
  const { page, api } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  // Both see one car. They call the next thing by two names, and only Lena sees a person.
  const said = {
    Lena: [box("car", car!), box("car", thing!), box("person", person!)],
    Tom: [box("car", car!), box("two_wheeler", thing!)],
  };
  for (const [name, upserts] of Object.entries(said)) {
    const { api } = await world.person(name, "reviewer", project);
    await api.call("POST", `/tasks/${task.id}/claim`, {});
    await api.call("POST", `/tasks/${task.id}/submit`, { base_version: 0, upserts });
  }

  await take(page, task);
  const bar = page.getByRole("group", { name: "What people said differently" });
  await expect(bar).toContainText("1/2"); // it begins with the first one
  await page.keyboard.press("Escape");
  await expect(bar).toContainText("2 to decide");
  /** What is asked about can be seen, and is large enough to judge it. */
  const isInSight = ([x, y, w, h]: Place, on = page) =>
    expect(async () => {
      const at = await pictureOn(on);
      const picture = (await on.getByRole("application", { name: /^Picture/ }).boundingBox())!;
      const [[left, top], [right, bottom]] = [at([x, y]), at([x + w, y + h])];
      expect(Math.max(right - left, bottom - top)).toBeGreaterThan(90);
      expect(Math.min(left - picture.x, top - picture.y)).toBeGreaterThan(0);
      expect(right).toBeLessThan(picture.x + picture.width);
      expect(bottom).toBeLessThan(picture.y + picture.height);
    }).toPass({ timeout: 5_000 });

  await page.keyboard.press("Enter");
  await expect(bar).toContainText("1/2");
  await isInSight(thing!);
  await expect(bar.getByRole("button", { name: /^Car/ })).toBeVisible();
  await bar.getByRole("button", { name: /^Bicycle/ }).click();

  // The next one comes by itself.
  await expect(bar).toContainText("2/2");
  await isInSight(person!);
  await expect(bar.getByRole("button", { name: /^Keep/ })).toBeVisible();
  await expect(bar.getByRole("button", { name: /^Remove/ })).toBeVisible();
  await page.keyboard.press("e"); // neither of them: it is there, but a little further right
  const selected = page.getByRole("group", { name: "What is selected" });
  await expect(selected.getByRole("button", { name: /^Done/ })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(bar).toContainText("2 settled");

  await saved(page);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByText("Accepted", { exact: true })).toBeVisible();
  const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
  const places = new Map(annotations.map(({ class_id, data }) => [class_id, data]));
  expect(places.size).toBe(3);
  expect(places.get("car")).toMatchObject(box("car", car!).data);
  expect(places.get("two_wheeler")).toMatchObject(box("two_wheeler", thing!).data);
  const { x, y } = places.get("person") as { x: number; y: number };
  expect([x > person![0], y]).toEqual([true, person![1]]);

  // Somebody else who changes it later is led through it as well.
  const { page: later } = await world.person("Grace", "manager", project);
  await later.goto(`/tasks/${task.id}`);
  const change = later.getByRole("button", { name: "Change", exact: true });
  await expect(change).toBeVisible();
  const loads: string[] = []; // another one would put a new picture over the first question
  later.on("request", (r) => r.url().includes(`/tasks/${task.id}?`) && loads.push(r.method()));
  await change.click();
  await ready(later);
  await expect(later.getByRole("group", { name: "What people said differently" })).toContainText("1/"); // biome-ignore format: one line
  await isInSight(thing!, later);
  expect(loads).toEqual([]);
});

test("a reviewer puts a page in order that two people read differently", async ({ world }) => {
  const project = await world.sample("papers", { labels_per_item: 2 });
  const { page, api } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "comfort-in-offices.pdf")!;
  const tops = [100, 200, 300];
  // For Tom the last of three parts comes before the second.
  for (const [name, order] of Object.entries({ Lena: [0, 1, 2], Tom: [0, 2, 1] })) {
    const { api } = await world.person(name, "reviewer", project);
    await api.call("POST", `/tasks/${task.id}/claim`, {});
    const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
    const parts = tops.map((y) => {
      const part = box("text", [60, y, 400, 60]);
      return { ...part, data: { ...part.data, page: 0 } };
    });
    const link = (from: number, to: number) => ({
      id: randomUUID(),
      class_id: "read_next",
      kind: "relation",
      data: { source: parts[from]!.id, target: parts[to]!.id },
    });
    await api.call("POST", `/tasks/${task.id}/submit`, {
      base_version: 0,
      deletes: annotations.map((a) => a.id), // what a model suggested
      upserts: [...parts, ...order.slice(1).map((to, i) => link(order[i]!, to))],
    });
  }

  await take(page, task);
  const bar = page.getByRole("group", { name: "What people said differently" });
  await expect(bar).toContainText("Order");
  await page.keyboard.press("e");
  const doing = page.getByRole("group", { name: "What you are doing" });
  await expect(doing).toContainText("Click what comes first");
  await page.keyboard.press("Escape"); // leads back to the question
  await expect(bar).toContainText("Order");
  await page.keyboard.press("e");
  const at = await pictureOn(page);
  for (const part of [2, 0, 1]) await page.mouse.click(...at([260, tops[part]! + 30]));
  await page.keyboard.press("Enter");
  await expect(bar).toContainText("1 settled");

  await saved(page);
  const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
  const topOf = new Map(annotations.map(({ id, data }) => [id, (data as { y?: number }).y]));
  const links = annotations.filter((a) => a.kind === "relation").map(({ data }) => data as { source: string; target: string }); // biome-ignore format: one line
  const read = links.map(({ source, target }) => [topOf.get(source), topOf.get(target)]);
  expect(read.sort()).toEqual([[100, 200], [300, 100]]); // biome-ignore format: one line
});

test("what two people wrote does not lie on what they read", async ({ world }) => {
  const project = await world.sample("papers", { labels_per_item: 2 });
  const { page } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "comfort-in-offices.pdf")!;
  const places: Place[] = [[60, 100, 400, 60], [60, 600, 400, 60]]; // biome-ignore format: one line
  for (const name of ["Lena", "Tom"]) {
    const { api } = await world.person(name, "reviewer", project);
    await api.call("POST", `/tasks/${task.id}/claim`, {});
    const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
    const text = `${name} read that people work less when they are warm.`;
    const parts = places.slice(name === "Tom" ? 1 : 0).map((place) => box("text", place));
    await api.call("POST", `/tasks/${task.id}/submit`, {
      base_version: 0,
      deletes: annotations.map((a) => a.id), // what a model suggested
      upserts: parts.map((p) => ({ ...p, data: { ...p.data, page: 0 }, attributes: { text } })),
    });
  }

  await take(page, task);
  const { page: phone } = await world.phone(); // there the bar takes its room from the page
  await phone.goto(`/tasks/${task.id}?stage=review`);
  await ready(phone);
  for (const screen of [page, phone]) {
    const bar = screen.getByRole("group", { name: "What people said differently" });
    await expect(bar).toContainText("1/2"); // the upper one, which only Lena marked
    await bar.getByRole("button", { name: "Next" }).click(); // brings up the lower one, and no more
    await expect(bar).toContainText("Tom read");
    await expect(bar).toContainText("2/2");
    const [, bottom] = (await pictureOn(screen))([60, 660]);
    expect(bottom).toBeLessThan((await bar.boundingBox())!.y);
  }
});

test("a reviewer types what neither of two people heard", async ({ world }) => {
  const project = await world.sample("voices", { labels_per_item: 2 });
  const { page, api } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "barber-in-a-hurry.mp3")!;
  for (const [name, text] of Object.entries({ Lena: "That I want.", Tom: "That I went." })) {
    const { api } = await world.person(name, "reviewer", project);
    await api.call("POST", `/tasks/${task.id}/claim`, {});
    const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
    const turn = { class_id: "speaker_1", kind: "segment" };
    await api.call("POST", `/tasks/${task.id}/submit`, {
      base_version: 0,
      deletes: annotations.map((a) => a.id), // what a model suggested
      upserts: [
        { ...turn, id: randomUUID(), data: { start_ms: 19_050, end_ms: 23_500, text } },
        { id: randomUUID(), class_id: "clarity", kind: "answer", data: { value: "clear" } },
      ],
    });
  }

  await take(page, task);
  const bar = page.getByRole("group", { name: "What people said differently" });
  await expect(bar).toContainText("Words");
  await page.keyboard.press("e");
  await expect(page.getByRole("textbox", { name: /^What is said at/ })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("That I won't.");
  await page.keyboard.press("Enter");
  await expect(bar).toContainText("1 settled");
  await page.keyboard.press("x"); // nobody writes any more

  await saved(page);
  const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
  const said = annotations.find((a) => a.kind === "segment")!;
  expect(said.data).toMatchObject({ text: "That I won't." });

  // On a phone the versions stand where the player is otherwise, and it is still there.
  const { page: phone } = await world.phone();
  await phone.goto(`/tasks/${task.id}?stage=review`);
  await expect(phone.getByRole("button", { name: "Play", exact: true })).toBeVisible();
});

test("a reviewer goes through what one person marked, and corrects it on the way", async ({
  world,
}) => {
  const project = await world.sample("street", { labels_per_item: 1, review_percent: 100 });
  const { page, api } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "motorway-groningen.jpg")!;
  const lena = await world.person("Lena", "reviewer", project);
  await lena.api.call("POST", `/tasks/${task.id}/claim`, {});
  await lena.api.call("POST", `/tasks/${task.id}/submit`, {
    base_version: 0,
    upserts: [box("car", car!), box("car", thing!), box("person", person!)],
  });

  await take(page, task);
  const left = page.getByRole("group", { name: "What is left to check" });
  const open = page.getByRole("group", { name: "What is selected" });
  await expect(left).toContainText("3 to check");
  await page.keyboard.press("Enter");
  await expect(open).toContainText("Car 1");
  await page.keyboard.press("Enter"); // this one is right
  await expect(open).toContainText("Car 2");
  await page.keyboard.press("4"); // it is a bicycle
  await expect(open).toContainText("Bicycle or motorcycle 1");
  await page.keyboard.press("Enter");
  await expect(open).toContainText("Person 1");
  await page.keyboard.press("Delete"); // and nobody stands there

  const done = page.getByRole("group", { name: "Review" });
  await expect(done).toContainText("Checked");
  await done.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByText("Accepted", { exact: true })).toBeVisible();
  const { annotations } = await api.call<Workspace>("GET", `/tasks/${task.id}`);
  expect(annotations.map((a) => a.class_id).sort()).toEqual(["car", "two_wheeler"]);
});
