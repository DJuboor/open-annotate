/** Sentences, the words in them and the sounds in those, which lie under each other. */
import { execFileSync } from "node:child_process";
import type { Schemas } from "../src/api/client";
import { expect, stored, take, test } from "./world";

/**
 * Given the recording of a sentence, people type what is said. One key divides it into its words,
 * and another press a word into its sounds. ELAN gets the three layers, each in the one above it.
 */
test("a sentence is divided into words and sounds with one key, and goes to ELAN in layers", async ({
  world,
}) => {
  const project = await world.sample("words", { review_percent: 0 });
  const { page } = world.owner;
  const task = (await world.open(project)).find((t) => t.item_key === "ride-dude-home.flac")!;
  await take(page, task);
  await page.getByRole("button", { name: "Remove all" }).click();
  await expect(page.getByRole("button", { name: /^\d+ sounds? without a label/ })).toBeVisible();

  await page.keyboard.press("1");
  await page.keyboard.press("h");
  await page.keyboard.type("ride home");
  await page.keyboard.press("Escape");
  await page.keyboard.press("y");
  await page.keyboard.press("y");
  const layer = async (id: string) =>
    (await stored(world.owner, task))
      .filter((label) => label.class_id === id)
      .map((label) => label.data as Schemas["Segment"])
      .sort((a, b) => a.start_ms - b.start_ms);
  await expect
    .poll(async () => (await layer("sound")).map((s) => s.text).join(" "))
    .toBe("r i d e");
  const [[sentence], words, sounds] = [
    await layer("sentence"),
    await layer("word"),
    await layer("sound"),
  ];
  expect(words.map((word) => word.text)).toEqual(["ride", "home"]);
  expect(words[0]!.start_ms).toBe(sentence!.start_ms);
  expect(words[1]!.end_ms).toBe(sentence!.end_ms);
  expect(sounds[0]!.start_ms).toBe(words[0]!.start_ms);
  expect(sounds[3]!.end_ms).toBe(words[0]!.end_ms);

  await page.keyboard.press("q");
  await page.keyboard.press("1"); // clear enough to tell the sounds apart
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(page.getByRole("heading", { name: "ride-dude-home.flac" })).toBeHidden();
  const file = await world.exported(project, "elan", (archive) =>
    execFileSync("unzip", ["-p", archive, "*ride-dude-home.eaf"], { encoding: "utf8" }),
  );
  const tiers = [...file.matchAll(/<TIER ([^>]*)>/g)].map(([, about]) =>
    ["TIER_ID", "PARENT_REF"].map((name) => about!.match(`${name}="([^"]*)"`)?.[1]),
  );
  expect(tiers).toEqual([
    ["Sentence", undefined],
    ["Translation", "Sentence"],
    ["Word", "Sentence"],
    ["Gloss", "Word"],
    ["Sound", "Word"],
  ]);
});
