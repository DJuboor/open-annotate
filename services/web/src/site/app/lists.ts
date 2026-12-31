/** Lists of items and tasks, and how many there are. */
import type { Schemas } from "@/api/client";
import { itemsWith, tasksWith } from "./filters";
import { on } from "./server";

type Item = Schemas["ItemOut"];
type Task = Schemas["TaskRow"];

// --- Items ----------------------------------------------------------------------------------

/** What items are sorted by. null comes last, whichever way it goes. */
function sortedBy(item: Item, by: string): string | number | null {
  if (by === "name") return item.key;
  if (by.startsWith("metadata:")) {
    const value = item.metadata[by.slice(9)];
    return typeof value === "number" ? value : value == null ? null : String(value);
  }
  return item.signals[by] ?? null;
}

function sorted(items: Item[], sort: string | null | undefined): Item[] {
  if (!sort) return items;
  if (sort === "oldest") return [...items].reverse();
  const [by, way] = sort.startsWith("-") ? [sort.slice(1), -1] : [sort, 1];
  return [...items].sort((a, b) => {
    const [x, y] = [sortedBy(a, by), sortedBy(b, by)];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    if (typeof x === "number" && typeof y === "number") return (x - y) * way;
    return String(x).localeCompare(String(y), undefined, { numeric: true }) * way;
  });
}

on("post", "/datasets/{dataset_id}/items/query", async ({ ids: [dataset], body }) => {
  const items = sorted(await itemsWith(dataset!, body.filter), body.sort);
  const from = body.offset ?? 0;
  const page = items.slice(from, from + (body.limit ?? 100));
  return { items: page, next: from + page.length < items.length ? page.at(-1)!.id : null };
});

on("post", "/datasets/{dataset_id}/items/count", async ({ ids: [dataset], body }) => ({
  count: (await itemsWith(dataset!, body)).length,
}));

// --- Tasks ----------------------------------------------------------------------------------

type Order = NonNullable<Schemas["TaskQuery"]["order"]>;
const ORDER: Record<Order, ((a: Task, b: Task) => number) | null> = {
  newest: null,
  queue: (a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1),
  most_labels: (a, b) => b.annotation_count - a.annotation_count,
  fewest_labels: (a, b) => a.annotation_count - b.annotation_count,
};

/** The part of a list that begins after the one with this id. */
function pageOf<T>(
  all: T[],
  idOf: (one: T) => string,
  after: string | null | undefined,
  limit: number,
) {
  const from = after ? all.findIndex((one) => idOf(one) === after) + 1 : 0;
  const items = all.slice(from, from + limit);
  return { items, next: from + limit < all.length ? idOf(items.at(-1)!) : null };
}

on("post", "/projects/{project_id}/tasks/query", async ({ ids: [project], body }) => {
  const rows = (await tasksWith(project!, body.filter)).map((t) => t.row);
  const order = ORDER[body.order ?? "newest"];
  return pageOf(order ? rows.sort(order) : rows, (t) => t.id, body.after, body.limit ?? 100);
});

on("post", "/projects/{project_id}/tasks/cards", async ({ ids: [project], body }) => {
  const cards = (await tasksWith(project!, body.filter)).map((t) => t.card);
  return pageOf(cards, (c) => c.task.id, body.after, body.limit ?? 100);
});

on("post", "/projects/{project_id}/tasks/count", async ({ ids: [project], body }) => {
  const all = (await tasksWith(project!, body.filter)).map((t) => t.row);
  const chosen = body.task_ids ? all.filter((t) => body.task_ids!.includes(t.id)) : all;
  const work = chosen.filter((t) => !t.is_gold);
  const count = (state: Task["state"]) => work.filter((t) => t.state === state).length;
  const [todo, review] = [count("todo"), count("review")];
  return {
    total: work.length,
    todo,
    review,
    done: count("done"),
    skipped: count("skipped"),
    gold: chosen.length - work.length,
    to_annotate: todo,
    annotate_places: todo,
    to_review: review,
    in_hands: 0,
    reviews_in_hands: 0,
    labelers: [],
  };
});
