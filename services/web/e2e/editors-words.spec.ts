/** Labels in texts that belong together: the same thing named many times, and relations. */
import type { components } from "../src/api/schema";
import { drag, expect, placeOf, stored, take, test } from "./world";

type Schemas = components["schemas"];
type Project = Schemas["ProjectDetail"];

test("mentions of one person are joined, and a fact is chosen from a list at the pointer", async ({
  world,
}) => {
  const { owner, orgId } = world;
  const { page, api } = owner;
  const dataset = await api.call<{ id: string }>("POST", `/orgs/${orgId}/datasets`, {
    name: "Facts",
  });
  const text =
    "Ada Lovelace was born in London. She was a writer, and Lovelace died in Marylebone.";
  await api.call("POST", `/datasets/${dataset.id}/items`, {
    items: [{ key: "ada", modality: "text", content: { text } }],
  });
  const between = { source: ["person"], target: ["place"] };
  const project = await api.call<Project>("POST", `/orgs/${orgId}/projects`, {
    name: "Facts",
    modality: "text",
    dataset_id: dataset.id,
    label_schema: {
      classes: ["person", "place"].map((id) => ({
        id,
        name: id,
        color: "#0072B2",
        kinds: ["span"],
      })),
      relations: [
        { id: "same_as", name: "same as", means: "same" },
        { id: "born_in", name: "born in", ...between },
        { id: "died_in", name: "died in", ...between },
      ],
    },
  });
  await expect.poll(async () => (await world.open(project)).length).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);

  await page.keyboard.press("1");
  await drag(page, await placeOf(page, "Ada"), await placeOf(page, "Lovelace"));
  await page.keyboard.press("Shift+R");
  await page.mouse.click(...(await placeOf(page, "She")));
  const later = await placeOf(page, "Lovelace died");
  await page.mouse.click(later[0] - 20, later[1]);
  await page.keyboard.press("Escape");
  await expect(page.getByText("3 times")).toBeVisible();

  await page.mouse.dblclick(...(await placeOf(page, "Marylebone")));
  await page.keyboard.press("2");
  await page.keyboard.press("Escape");
  await page.keyboard.press("r");
  await page.mouse.click(...(await placeOf(page, "She")));
  await page.mouse.click(...(await placeOf(page, "Marylebone")));
  const list = page.getByRole("combobox", { name: "Which relation is it?" });
  await expect(list).toBeFocused();
  const facts = async () =>
    (await stored(owner, task!)).filter((l) => l.kind === "relation" && l.class_id !== "same_as");
  expect(await facts()).toHaveLength(0); // nothing wrong is there in between
  await page.keyboard.type("died");
  await page.keyboard.press("Enter");
  await expect(list).toBeHidden();

  const labels = await stored(owner, task!);
  const words = new Map(
    labels.flatMap(({ id, kind, data }) => {
      const { start, end } = data as Schemas["Span"];
      return kind === "span" ? [[id, text.slice(start, end)]] : [];
    }),
  );
  expect([...words.values()].sort()).toEqual(["Ada Lovelace", "Lovelace", "Marylebone", "She"]);
  const [fact] = await facts();
  expect(fact!.class_id).toBe("died_in");
  const { source, target } = fact!.data as Schemas["Relation"];
  expect([words.get(source), words.get(target)]).toEqual(["She", "Marylebone"]);
  expect(labels.filter((l) => l.class_id === "same_as")).toHaveLength(2);
});

test("words of a formatted answer are stored where they stand in its Markdown", async ({
  world,
}) => {
  const { owner, orgId } = world;
  const { page, api } = owner;
  const answer =
    "The **old town** is *compact*.\n\n- See the [city guide](https://example.com/?a=b) first\n- A ticket is 6 PLN &amp; up";
  const dataset = await api.call<{ id: string }>("POST", `/orgs/${orgId}/datasets`, {
    name: "Trips",
  });
  const content = {
    messages: [{ role: "user", content: "What should I see?" }],
    responses: [{ id: "a", content: answer }],
  };
  await api.call("POST", `/datasets/${dataset.id}/items`, {
    items: [{ key: "trip", modality: "chat", content }],
  });
  const project = await api.call<Project>("POST", `/orgs/${orgId}/projects`, {
    name: "Trips",
    modality: "chat",
    dataset_id: dataset.id,
    label_schema: {
      classes: [{ id: "wrong", name: "Wrong", color: "#D55E00", kinds: ["span"] }],
    },
  });
  await expect.poll(async () => (await world.open(project)).length).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);
  const marked = async () =>
    (await stored(owner, task!)).map(({ data }) => {
      const { start, end, target } = data as Schemas["Span"];
      expect(target).toBe("responses/a");
      return answer.slice(start, end);
    });

  // The first words wait for a class. From then on, words get it at once.
  await drag(page, await placeOf(page, "old"), await placeOf(page, "compact"));
  await page.getByRole("toolbar", { name: "Class of these words" }).getByText("Wrong").click();
  await expect(page.locator("[data-label]")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await drag(page, await placeOf(page, "guide"), await placeOf(page, "first"));
  await page.keyboard.press("Escape");
  await drag(page, await placeOf(page, "6"), await placeOf(page, "up"));
  await page.keyboard.press("Escape");
  expect(await marked()).toEqual([
    "old town** is *compact",
    "guide](https://example.com/?a=b) first",
    "6 PLN &amp; up",
  ]);
  await expect(page.getByRole("link", { name: "Open the link" })).toHaveAttribute(
    "href",
    "https://example.com/?a=b",
  );

  // The keyboard goes over the words of the page, and a label can be made longer with it.
  await page.mouse.click(...(await placeOf(page, "6 PLN")));
  await page.keyboard.press("Shift+Alt+ArrowLeft");
  expect((await marked()).at(-1)).toBe("is 6 PLN &amp; up");

  // Every character shows at the press of a key, with the labels where they were.
  await page.keyboard.press("Escape");
  await page.keyboard.press("f");
  await expect(page.locator("[data-text]").last()).toContainText("- A ticket is 6 PLN &amp; up");
  await expect(page.locator("[data-label]")).toHaveCount(3);
});
