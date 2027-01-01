/** Which items and tasks a filter means, as the server would find them. */
import type { Schemas } from "@/api/client";
import { fromBase64, has } from "@/map/bits";
import { opened, schemaOf } from "./decided";
import { answerTo, cardsOn, datasetOf, type InProject, projectOf } from "./recording";

type ItemFilter = Schemas["ItemFilter"];
type TaskFilter = Schemas["TaskFilter"];
type Item = Schemas["ItemOut"];
type Task = Schemas["TaskRow"];
type Ends = [number | null, number | null];
type Test<T> = (one: T) => boolean;

/** The states of work that somebody still has to do. */
export const HELD = ["active", "assigned", "returned"];

const same = (a: unknown, b: unknown) => String(a) === String(b);
const within = (value: unknown, [low, high]: Ends) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  Number(value) >= (low ?? -Infinity) &&
  Number(value) <= (high ?? Infinity);

/** What is known of an item in both kinds of filters. */
const described = ({
  tags,
  without_tags,
  metadata,
  numbers,
}: ItemFilter | TaskFilter): Test<Item>[] => [
  (i) => (tags ?? []).every((tag) => i.tags.includes(tag)),
  (i) => !(without_tags ?? []).some((tag) => i.tags.includes(tag)),
  (i) =>
    Object.entries(metadata ?? {}).every(([field, wanted]) =>
      [wanted].flat().some((value) => same(value, i.metadata[field])),
    ),
  (i) => Object.entries(numbers ?? {}).every(([field, ends]) => within(i.metadata[field], ends)),
];

const says = (words: string, ...texts: (string | null | undefined)[]) =>
  texts.some((text) => text?.toLowerCase().includes(words.toLowerCase()));

const passes = <T>(one: T, tests: Test<T>[]) => tests.every((test) => test(one));

/** The items of a dataset that match, newest first. */
export async function itemsWith(
  dataset: string,
  f: ItemFilter | null | undefined,
): Promise<Item[]> {
  const inDataset = await datasetOf(dataset);
  const { rows } = inDataset;
  if (!f) return rows;
  const tests: Test<Item>[] = [...described(f)];
  if (f.q) tests.push((i) => says(f.q!, i.key, i.preview));
  if (f.modality) tests.push((i) => i.modality === f.modality);
  if (f.state) tests.push((i) => i.state === f.state);
  tests.push((i) =>
    Object.entries(f.signals ?? {}).every(([name, ends]) => within(i.signals[name], ends)),
  );
  if (f.added_after) tests.push((i) => i.created_at >= f.added_after!);
  if (f.added_before) tests.push((i) => i.created_at < f.added_before!);
  if (f.points) {
    const bits = fromBase64(f.points.bits);
    const cards = cardsOn(inDataset, f.points.map_id);
    const at = new Set(cards.filter((c) => c.n !== null && has(bits, c.n)).map((c) => c.id));
    tests.push((i) => at.has(i.id));
  }
  for (const [project, isIn] of [
    [f.in_project, true],
    [f.not_in_project, false],
  ] as const) {
    if (!project) continue;
    const used = new Set((await projectOf(project)).rows.map((t) => t.item_id));
    tests.push((i) => used.has(i.id) === isIn);
  }
  if (typeof f.used === "boolean") {
    // Whatever was in the dataset first is in every project with it.
    const { id } = rows.at(-1)!;
    const { uses } = (await answerTo(`/items/${id}`)) as Schemas["ItemDetail"];
    const all = await Promise.all(uses.map(async (u) => (await projectOf(u.project_id)).rows));
    const used = new Set(all.flat().map((t) => t.item_id));
    tests.push((i) => used.has(i.id) === f.used);
  }
  return rows.filter((i) => passes(i, tests));
}

/** Whether a task has comments that are not resolved, or that nobody has answered yet. */
async function isAsked({ id, comment_count, people }: Task, isUnanswered: boolean) {
  const here = opened.tasks.get(id)?.start.comments;
  if (!here && !comment_count) return false;
  const all = here ?? ((await answerTo(`/tasks/${id}/comments`)) as Schemas["CommentOut"][]);
  const open = all.filter((c) => !c.resolved_at);
  const last = open.at(-1)?.author?.id;
  const isAnswered =
    new Set(open.map((c) => c.author?.id)).size > 1 &&
    !people.some((p) => p.stage === "annotate" && p.user.id === last);
  return open.length > 0 && !(isUnanswered && isAnswered);
}

/** The tasks of a project that match, newest first, each with its card. */
export async function tasksWith(
  project: string,
  f: TaskFilter | null | undefined,
): Promise<{ row: Task; card: InProject["cards"][number] }[]> {
  const inProject = await projectOf(project);
  const { rows, classes, suggested } = inProject;
  const cards = f?.points ? cardsOn(inProject, f.points.map_id) : inProject.cards;
  const all = rows.map((row, i) => ({ row, card: cards[i]! }));
  if (!f) return all;
  const tests: Test<(typeof all)[number]>[] = [];
  const row = (test: Test<Task>) => tests.push((t) => test(t.row));
  if (f.task_id) row((t) => t.id === f.task_id);
  // What counts: the final labels, or while there are none, those that people submitted.
  const counted = ({ row, card }: (typeof all)[number]) =>
    card.task.said.filter((s) => s.is_final || row.state !== "done");
  if (f.q) {
    const { questions = [] } = await schemaOf(project);
    const written = new Set(questions.filter((q) => q.type === "text").map((q) => q.id));
    tests.push((t) => {
      const texts = counted(t).filter((s) => written.has(s.question_id!));
      return says(f.q!, t.row.item_key, t.row.preview, ...texts.map((s) => s.text));
    });
  }
  if (f.states?.length) row((t) => f.states!.includes(t.state));
  if (f.batch_id) row((t) => t.batch_id === f.batch_id);
  if (f.user_id || f.in_hands)
    row((t) =>
      t.people.some(
        (p) => (!f.user_id || p.user.id === f.user_id) && (!f.in_hands || HELD.includes(p.state)),
      ),
    );
  if (f.unassigned) row((t) => !t.people.length);
  if (typeof f.is_gold === "boolean") row((t) => t.is_gold === f.is_gold);
  const returns = Math.max(f.min_returns ?? 0, f.returned ? 1 : 0);
  if (returns) row((t) => t.returns >= returns);
  if (typeof f.max_agreement === "number")
    row((t) => t.agreement !== null && t.agreement <= f.max_agreement!);
  if (typeof f.disputed_below === "number")
    tests.push(
      ({ card }) => card.task.disputed || (!!f.or_settled && (card.task.agreement ?? 1) < 1),
    );
  const submitted = (t: Task) =>
    t.people.filter((p) => p.stage === "annotate" && p.state === "submitted").length;
  if (f.fewer_people_than) row((t) => submitted(t) < f.fewer_people_than!);
  if (f.min_people) row((t) => submitted(t) >= f.min_people!);
  if (f.has_open_comments || f.has_unanswered_comments) {
    const asked = await Promise.all(rows.map((t) => isAsked(t, !!f.has_unanswered_comments)));
    const wanted = new Set(rows.filter((_, i) => asked[i]));
    row((t) => wanted.has(t));
  }
  if (typeof f.finished_by_model === "boolean")
    row((t) => (t.state === "done" && t.finished_by !== null) === f.finished_by_model);
  if (f.finished_since) row((t) => !!t.completed_at && t.completed_at >= f.finished_since!);
  if (f.finished_until) row((t) => !!t.completed_at && t.completed_at < f.finished_until!);
  if (f.class_id)
    tests.push(
      (t) =>
        !!classes[t.row.id]?.includes(f.class_id!) ||
        counted(t).some((s) => (s.question_id ?? s.value) === f.class_id),
    );
  if (f.suggested_class_id)
    row(
      (t) =>
        t.state !== "done" && !submitted(t) && !!suggested[f.suggested_class_id!]?.includes(t.id),
    );
  for (const wanted of f.answers ?? [])
    tests.push((t) =>
      counted(t).some((s) => [s.value].flat().some((v) => `${s.question_id}:${v}` === wanted)),
    );
  // Nothing in the invented work fell out of its label schema.
  if (f.misfits || f.before_schema_change) return [];
  if (f.points) {
    const bits = fromBase64(f.points.bits);
    tests.push(({ card }) => card.n !== null && has(bits, card.n));
  }
  if (
    [f.tags, f.without_tags].some((l) => l?.length) ||
    [f.metadata, f.numbers].some((o) => o && Object.keys(o).length)
  ) {
    const datasets = [...new Set(rows.map((t) => t.dataset_id))];
    const items = (await Promise.all(datasets.map(datasetOf))).flatMap((d) => d.rows);
    const known = new Map(items.map((i) => [i.id, i]));
    const wanted = described(f);
    row((t) => passes(known.get(t.item_id)!, wanted));
  }
  return all.filter((t) => passes(t, tests));
}
