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
