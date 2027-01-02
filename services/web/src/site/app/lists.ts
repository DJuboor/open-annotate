/** Lists of items and tasks, and how many there are. */
import type { Schemas } from "@/api/client";
import { HELD, itemsWith, tasksWith } from "./filters";
import { answerTo } from "./recording";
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
  most_labels: (a, b) => b.annotation_count - a.annotation_count || (a.id < b.id ? 1 : -1),
  fewest_labels: (a, b) => a.annotation_count - b.annotation_count || (a.id < b.id ? -1 : 1),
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

/** Labels by their names only. Who chooses gold tasks sees no more of them. */
function labelsIn(said: Schemas["Said"][]): Schemas["AnnotationOut"][] {
  const labels = said.flatMap(({ question_id, target, value, text }) =>
    question_id
      ? [{ kind: "answer", class_id: question_id, data: { value, target } }]
      : Array.from({ length: Number.parseInt(text, 10) || 1 }, () => ({
          ...{ kind: "bbox", class_id: value, data: {} },
        })),
  );
  return labels as unknown as Schemas["AnnotationOut"][];
}

on("post", "/projects/{project_id}/tasks/read", async ({ ids: [project], body }) => {
  const found = await tasksWith(project!, body.filter);
  const { items, next } = pageOf(found, (t) => t.row.id, body.after, body.limit ?? 100);
  const tasks = items.map(({ row, card }) => ({
    ...row,
    ...{ media_type: "", url: null, content: null, metadata: {}, tags: [] },
    labels: labelsIn(card.task.said.filter((s) => s.is_final)),
  }));
  return { items: tasks, next };
});

on("post", "/projects/{project_id}/tasks/count", async ({ ids: [project], body }) => {
  const all = (await tasksWith(project!, body.filter)).map((t) => t.row);
  const chosen = body.task_ids ? all.filter((t) => body.task_ids!.includes(t.id)) : all;
  const work = chosen.filter((t) => !t.is_gold);
  const count = (state: Task["state"]) => work.filter((t) => t.state === state).length;
  const { workflow } = (await answerTo(`/projects/${project}`)) as Schemas["ProjectDetail"];
  const isHeld = (t: Task) => t.people.some((p) => HELD.includes(p.state));
  const free = work
    .filter((t) => t.state === "todo")
    .map((t) => (workflow.labels_per_item ?? 1) - t.people.length)
    .filter((places) => places > 0);
  const held = chosen.filter(isHeld);
  const reviews = work.filter((t) => t.state === "review");
  const labeled = reviews.flatMap((t) => t.people.filter((p) => p.stage === "annotate"));
  const users = new Map(labeled.map((p) => [p.user.id, p.user]));
  const labelers = [...users.values()].map((user) => ({
    user,
    tasks: labeled.filter((p) => p.user.id === user.id).length,
  }));
  return {
    total: chosen.length,
    todo: count("todo"),
    review: reviews.length,
    done: count("done"),
    skipped: count("skipped"),
    gold: chosen.length - work.length,
    to_annotate: free.length,
    annotate_places: free.reduce((sum, places) => sum + places, 0),
    to_review: reviews.filter((t) => !isHeld(t)).length,
    in_hands: held.length,
    reviews_in_hands: held.filter((t) => t.state === "review").length,
    labelers: labelers.sort((a, b) => b.tasks - a.tasks || a.user.name.localeCompare(b.user.name)),
  };
});
