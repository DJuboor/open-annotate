/**
 * What people change about items: tags and metadata. The recorded items change, so lists, filters and
 * the map find it. And what is asked about some items at once, or about one.
 */
import type { Schemas } from "@/api/client";
import { bitsOf, fromBase64, toBase64 } from "@/map/bits";
import { itemsWith } from "./filters";
import { answerTo, cardsOn, datasetOf, projectOf, recorded, type Search } from "./recording";
import { NEEDS_SERVER, on, Refused } from "./server";

type Item = Schemas["ItemOut"];
type Change = Schemas["ItemChange"];
type Chosen = Pick<Schemas["Selection"], "item_ids" | "filter">;
type Counts<T = string> = [T, number][];

const NOTHING = 255; // the code of points that a color says nothing about
const get = async <T>(path: string, query?: URLSearchParams) => (await answerTo(path, query)) as T;

/** The datasets with other tags or metadata than when they were recorded. */
const changed = new Set<string>();

export const chosenIn = async (dataset: string, { item_ids, filter }: Chosen): Promise<Item[]> => {
  const ids = item_ids && new Set(item_ids);
  return (await itemsWith(dataset, filter)).filter((i) => !ids || ids.has(i.id));
};

/** Changes an item and returns what takes it back. */
export function change(item: Item, { add_tags = [], remove_tags = [], metadata = {} }: Change) {
  const before: Change = {
    id: item.id,
    add_tags: remove_tags.filter((tag) => item.tags.includes(tag)),
    remove_tags: add_tags.filter((tag) => !item.tags.includes(tag)),
    metadata: Object.fromEntries(Object.keys(metadata).map((k) => [k, item.metadata[k] ?? null])),
  };
  const tags = new Set([...item.tags, ...add_tags]);
  item.tags = [...tags].filter((tag) => !remove_tags.includes(tag)).sort();
  const fields = Object.entries({ ...item.metadata, ...metadata });
  item.metadata = Object.fromEntries(fields.filter(([, value]) => value !== null));
  changed.add(item.dataset_id);
  return before;
}

/** How many there are of each, the most frequent first. */
function counted<T>(all: T[]): Counts<T> {
  const counts = new Map<T, number>();
  for (const one of all) counts.set(one, (counts.get(one) ?? 0) + 1);
  return [...counts].sort(([a, n], [b, m]) => m - n || (String(a) < String(b) ? -1 : 1));
}
const tagsOf = (items: Item[]) => counted(items.flatMap((i) => i.tags));

on("post", "/datasets/{dataset_id}/items/edit", async ({ ids: [dataset], body }) => {
  const { action, items, tags = [], metadata } = body;
  if (action === "delete") throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  const chosen = await chosenIn(dataset!, items);
  const what = action === "set_metadata" ? { metadata } : { [action]: tags };
  const undo = chosen.map((item) => change(item, { id: item.id, ...what }));
  return { count: chosen.length, job: null, undo };
});

on("post", "/datasets/{dataset_id}/items/restore", async ({ ids: [dataset], body }) => {
  const known = new Map((await datasetOf(dataset!)).rows.map((i) => [i.id, i]));
  for (const before of body.items) change(known.get(before.id)!, before);
  return undefined;
});

/** An item with the tags it has now, and how far its tasks are. */
async function detailOf(id: string): Promise<[Schemas["ItemDetail"], Item]> {
  const item = await get<Schemas["ItemDetail"] | undefined>(`/items/${id}`);
  if (!item) throw new Refused(404, "not_found", "This item does not exist");
  const row = (await datasetOf(item.dataset_id)).rows.find((i) => i.id === id)!;
  const uses = item.uses.map(async (use) => {
    const task = (await projectOf(use.project_id)).rows.find((t) => t.id === use.task_id);
    return { ...use, state: task?.state ?? use.state };
  });
  const { tags, metadata } = row;
  return [{ ...item, tags, metadata, uses: await Promise.all(uses) }, row];
}

on("get", "/items/{item_id}", async ({ ids: [id] }) => (await detailOf(id!))[0]);

on("patch", "/items/{item_id}", async ({ ids: [id], body }) => {
  const [, row] = await detailOf(id!);
  Object.assign(row, JSON.parse(JSON.stringify(body)));
  changed.add(row.dataset_id);
  return (await detailOf(id!))[0];
});

// --- What there is to filter by, and to color by ---------------------------------------------

on("get", "/datasets/{dataset_id}/facets", async ({ ids: [id] }) => {
  const facets = await get<Schemas["Facets"]>(`/datasets/${id}/facets`);
  if (!changed.has(id!)) return facets;
  const { rows } = await datasetOf(id!);
  const measured = new Set(facets.numbers.map((n) => n.name));
  const fields = [...new Set(rows.flatMap((i) => Object.keys(i.metadata)))].sort();
  const metadata = fields
    .filter((field) => !measured.has(field))
    .map((field) => {
      const values = rows.flatMap((i) => (i.metadata[field] ?? []) as string | string[]);
      return { field, values: counted(values).slice(0, 50) };
    });
  return { ...facets, tags: tagsOf(rows), metadata };
});

on("get", "/datasets/{dataset_id}/map/layers", async ({ ids: [id], query }) => {
  const layers = await get<Schemas["LayerChoice"][]>(`/datasets/${id}/map/layers`, query);
  const { rows } = await datasetOf(id!);
  if (tagsOf(rows).length < 2) return layers;
  const at = layers.findIndex(({ by }) => /^(metadata|signal|project):/.test(by));
  return layers.toSpliced(at, 0, { by: "tag", name: "Tag", group: "Items" });
});

on("get", "/datasets/{dataset_id}/map/layer", async ({ ids: [id], query }) => {
  const by = query.get("by")!;
  const recordedLayer = () => get<Schemas["MapLayer"]>(`/datasets/${id}/map/layer`, query);
  if (by !== "tag" && !(by.startsWith("metadata:") && changed.has(id!))) return recordedLayer();
  const before = by === "tag" ? undefined : await recordedLayer();
  if (before && !before.values.length) return before; // from low to high
  const inDataset = await datasetOf(id!);
  const known = new Map(inDataset.rows.map((i) => [i.id, i]));
  const points = cardsOn(inDataset, query.get("map_id")!).flatMap(({ id, n }) =>
    n === null ? [] : [{ n, of: kindsOf(known.get(id)!, by) }],
  );
  const names = counted(points.flatMap((p) => p.of)).slice(0, 40);
  const codes = new Uint8Array(points.length).fill(NOTHING);
  // What has several tags gets the color of the rarest.
  for (const { n, of } of points) {
    const code = names.findLastIndex(([name]) => of.includes(name));
    if (code >= 0) codes[n] = code;
  }
  const values = names.map(([name, count], code) => {
    const others = points.filter(({ n, of }) => of.includes(name) && codes[n] !== code);
    const also = others.length
      ? toBase64(
          bitsOf(
            points.length,
            others.map((p) => p.n),
          ),
        )
      : null;
    return { value: name, name, color: null, count, differ: null, also };
  });
  return { by, name: before?.name ?? "Tag", codes: toBase64(codes), values };
});

// --- Some items at once, and what is like one ------------------------------------------------

/** What an item counts as, when the same number of each is taken. */
function kindsOf(item: Item, evenly: string): string[] {
  if (evenly === "tag") return item.tags;
  if (evenly === "folder") return item.key.split("/").slice(-2, -1);
  const value = item.metadata[evenly.replace("metadata:", "")];
  return value === undefined ? [] : [String(value)];
}

on("post", "/datasets/{dataset_id}/items/matching", async ({ ids: [id], body }) =>
  (await chosenIn(id!, body)).map((i) => i.id),
);

on("post", "/datasets/{dataset_id}/items/usage", async ({ ids: [id], body }) => {
  const items = await chosenIn(id!, body);
  const ids = new Set(items.map((i) => i.id));
  // Whatever was in the dataset first is in every project with it.
  const [{ uses }] = await detailOf((await datasetOf(id!)).rows.at(-1)!.id);
  const projects = await Promise.all(
    uses.map(async ({ project_id, project_name }) => {
      const tasks = (await projectOf(project_id)).rows.filter((t) => ids.has(t.item_id));
      return { id: project_id, name: project_name, items: tasks.length, tasks };
    }),
  );
  const tasks = projects.flatMap((p) => p.tasks);
  const done = tasks.filter((t) => t.state === "done");
  return {
    items: items.length,
    kinds: Object.fromEntries(counted(items.map((i) => i.modality))),
    tasks: tasks.length,
    worked_on: tasks.filter((t) => t.annotation_count).length,
    labels: done.reduce((sum, t) => sum + t.annotation_count, 0),
    projects: projects.filter((p) => p.items).map(({ id, name, items }) => ({ id, name, items })),
    tags: tagsOf(items),
    looks: items.slice(-5),
  };
});

on("post", "/datasets/{dataset_id}/items/tags", async ({ ids: [id], body }) => {
  const items = await chosenIn(id!, body);
  const tags = tagsOf(items).filter(([, n]) => n < items.length);
  const names = tags.map(([tag]) => tag);
  const has = (item: Item, tag: string) => item.tags.includes(tag);
  const pairs = names.flatMap((a) =>
    names.filter((b) => a < b).map((b): [string, string] => [a, b]),
  );
  return {
    items: items.length,
    tagged: items.filter((i) => names.some((tag) => has(i, tag))).length,
    tags,
    together: pairs.filter(([a, b]) => items.some((i) => has(i, a) && has(i, b))),
  };
});

on("get", "/datasets/{dataset_id}/kinds", async ({ ids: [id] }) => {
  const ways = await get<Schemas["KindsBy"][]>(`/datasets/${id}/kinds`);
  const { rows } = await datasetOf(id!);
  const kinds = tagsOf(rows).filter(([, n]) => n < rows.length).length;
  return kinds > 1 ? [{ evenly: "tag", name: "Tag", kinds }, ...ways] : ways;
});

on("post", "/datasets/{dataset_id}/items/spread", async ({ ids: [id], body }) => {
  const evenly = body.evenly!;
  const items = await chosenIn(id!, body);
  let of = (item: Item) => kindsOf(item, evenly);
  let names: string[] | undefined;
  if (evenly === "region") {
    const { map } = await get<Schemas["DatasetMapStatus"]>(`/datasets/${id}/map`);
    const query = new URLSearchParams({ by: "region", map_id: map!.id });
    const layer = await get<Schemas["MapLayer"]>(`/datasets/${id}/map/layer`, query);
    const codes = fromBase64(layer.codes);
    const cards = cardsOn(await datasetOf(id!), map!.id);
    const place = new Map(cards.map((c) => [c.id, codes[c.n!]]));
    of = ({ id }) => ((place.get(id) ?? NOTHING) === NOTHING ? [] : [String(place.get(id))]);
    names = layer.values.map((v) => v.name);
  }
  const kinds = counted(items.flatMap(of)).map(([kind, n]) => ({
    ...{ name: names?.[Number(kind)] ?? kind, items: n, taken: 0 },
  }));
  const some = items.filter((i) => of(i).length).length;
  const taken = Math.min(body.sample!, some);
  // The kind with the fewest so far gets the next one, until it has no more.
  for (let n = 0; n < taken; n++) {
    const free = kinds.filter((k) => k.taken < k.items);
    if (free.length) free.reduce((a, b) => (b.taken < a.taken ? b : a)).taken += 1;
  }
  return { taken, without: items.length - some, kinds };
});

on("post", "/datasets/{dataset_id}/search", async ({ ids: [dataset], body }) => {
  const id = body.item_id;
  const asked = new URLSearchParams(body.way ? { way: body.way } : {});
  const { map, way } = await get<Schemas["DatasetMapStatus"]>(`/datasets/${dataset}/map`, asked);
  const like =
    id && ((await recorded(`items-${id.at(-1)}`))[`like ${id} ${map?.id}`] as Search | undefined);
  if (!like) throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  const inDataset = await datasetOf(dataset!);
  const closeness = fromBase64(like.closeness!);
  const at = new Map(cardsOn(inDataset, map!.id).map((card) => [card.n, card.id]));
  return like.best
    .filter((n) => at.get(n) !== id)
    .slice(0, body.limit ?? 50)
    .map((n) => ({
      item: inDataset.rows.find((i) => i.id === at.get(n))!,
      way: way!,
      score: closeness[n]! / 255,
    }));
});
