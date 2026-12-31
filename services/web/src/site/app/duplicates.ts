/** Files that are there twice, and pictures that look alike: which of them stay. */
import type { Schemas } from "@/api/client";
import { change } from "./items";
import { answerTo, datasetOf } from "./recording";
import { NEEDS_SERVER, on, Refused } from "./server";

type Choice = Schemas["DuplicatesChoice"];

/** The groups that stay as they are, because somebody said so: the ids of their items. */
let kept: string[][] = [];

async function groupsIn(dataset: string, exact: boolean | null | undefined) {
  const path = `/datasets/${dataset}/duplicates`;
  const { groups } = (await answerTo(path)) as Schemas["Duplicates"];
  return groups.filter(
    (g) =>
      (exact ?? g.exact) === g.exact &&
      !kept.some((ids) => g.items.every((item) => ids.includes(item.id))),
  );
}

/** The ids of what can go. */
async function spareIn(dataset: string, { exact, keep = [] }: Choice): Promise<string[]> {
  const named = new Set(keep.flatMap((k) => k.item_ids));
  const spare = (await groupsIn(dataset, exact)).flatMap((g) => {
    const ids = g.items.map((i) => i.id);
    const isChosen = keep.some(
      (k) => k.exact === g.exact && k.item_ids.every((i) => ids.includes(i)),
    );
    return ids.filter((id) => (isChosen ? !named.has(id) : !g.stay.includes(id)));
  });
  return [...new Set(spare)].filter((id) => !named.has(id));
}

on("get", "/datasets/{dataset_id}/duplicates", async ({ ids: [id], query }) => {
  const exact = query.has("exact") ? query.get("exact") === "true" : null;
  const groups = await groupsIn(id!, exact);
  const spare = groups.reduce((sum, g) => sum + g.count - g.stay.length, 0);
  return { groups, group_count: groups.length, spare };
});

on("post", "/datasets/{dataset_id}/duplicates/spare", async ({ ids: [id], body }) => ({
  count: (await spareIn(id!, body)).length,
}));

on("post", "/datasets/{dataset_id}/duplicates/keep", ({ body }) => {
  kept.push(body.item_ids);
  return { undo: body.item_ids.map((id) => ({ id, kept_with: null })) };
});

on("post", "/datasets/{dataset_id}/duplicates/unkeep", ({ body }) => {
  kept = kept.filter((ids) => !body.items.some((item) => ids.includes(item.id)));
  return undefined;
});

on("post", "/datasets/{dataset_id}/duplicates/edit", async ({ ids: [id], body }) => {
  if (body.action === "delete") throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  const spare = new Set(await spareIn(id!, body));
  const items = (await datasetOf(id!)).rows.filter((i) => spare.has(i.id));
  for (const item of items) change(item, { id: item.id, add_tags: body.tags });
  return { count: items.length, job: null, undo: [] };
});
