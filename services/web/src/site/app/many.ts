/** Decisions about many tasks at once: settling where people differ, and one answer for an area. */
import type { Schemas } from "@/api/client";
import type { Workspace } from "@/editor/types";
import { decide, lookAt, opened, schemaOf, undo, undoAllOf } from "./decided";
import { tasksWith } from "./filters";
import { projectOf, recorded } from "./recording";
import { NEEDS_SERVER, on, Refused } from "./server";

type Answers = Schemas["AnswerIn"][];
type Annotation = Schemas["AnnotationOut"];

/** The labels of a task with these answers in place of what it says now. */
async function withAnswers(task: string, answers: Answers): Promise<Annotation[]> {
  const { annotations } = await lookAt(task);
  const isReplaced = ({ kind, class_id, data }: Annotation) =>
    kind === "answer" &&
    answers.some((a) => a.question_id === class_id && (a.target ?? null) === (data.target ?? null));
  return [
    ...annotations.filter((label) => !isReplaced(label)),
    ...answers.map(({ question_id, target, value }) => ({
      ...{ id: crypto.randomUUID(), class_id: question_id, kind: "answer" as const },
      data: target ? { value, target } : { value },
      ...{ attributes: {}, source: "human" as const, confidence: null, edited: false },
    })),
  ];
}

/** What the server writes down where somebody gave many tasks one answer. */
const BY_AREA = "Labeled by area";

async function answerWith(
  project: string,
  task: string,
  answers: Answers,
  at: string,
  comment?: string,
) {
  opened.tasks.delete(task);
  const annotations = answers.length ? await withAnswers(task, answers) : undefined;
  await decide(task, { project, stage: "review", state: "done", at, annotations, comment });
}

/** Has whoever gets a task next start with these answers. */
async function suggest(project: string, task: string, answers: Answers, at: string) {
  opened.tasks.delete(task);
  const annotations = await withAnswers(task, answers);
  const set: Schemas["LabelSet"] = {
    ...{ assignment_id: crypto.randomUUID(), user: null, origin: BY_AREA },
    ...{ stage: "suggest", state: "submitted", is_final: false, submitted_at: at, active_ms: 0 },
    annotations,
  };
  const file = await recorded(`tasks-${task.at(-1)}`);
  for (const name of [`/tasks/${task}`, `claim ${task}`]) {
    const look = file[name] as Workspace | undefined;
    if (look) file[name] = { ...look, annotations, others: [...look.others, set] };
  }
  const labels = `/tasks/${task}/labels`;
  file[labels] = [...(file[labels] as Schemas["LabelSet"][]), set];
  const { suggested } = await projectOf(project);
  for (const { question_id } of answers) suggested[question_id]!.push(task);
}

on("post", "/projects/{project_id}/settle", async ({ ids: [project], body }) => {
  const at = new Date().toISOString();
  return Promise.all(
    body.tasks.map(async ({ task_id, answers = [] }) => {
      await answerWith(project!, task_id, answers, at);
      return { task_id, state: "done" as const, problems: [], error: null };
    }),
  );
});

on("post", "/projects/{project_id}/settle/undo", ({ body }) =>
  body.task_ids.map((task_id) => {
    undo(task_id);
    return { task_id, state: "review" as const, problems: [], error: null };
  }),
);

type Chosen = Pick<Schemas["AnswerAll"], "task_ids" | "filter">;

const chosenIn = async (project: string, { task_ids, filter }: Chosen) =>
  (await tasksWith(project, filter)).filter(({ row }) => !task_ids || task_ids.includes(row.id));

/** Why these answers are not enough to finish a task that nobody has labeled. */
async function whyNot(project: string, answers: Answers): Promise<string | null> {
  const { classes, relations, questions = [] } = await schemaOf(project);
  const instead = "Give the answers to people as a start instead";
  if (classes?.length || relations?.length)
    return `This project has things to mark, so an answer alone does not finish an item that nobody has labeled. ${instead}`;
  const required = questions.filter((q) => q.required);
  const part = required.find((q) => q.scope && q.scope !== "item");
  if (part) return `“${part.title}” has to be answered for each part of an item. ${instead}`;
  const missing = required.find((q) => !q.show_if && !answers.some((a) => a.question_id === q.id));
  return missing ? `Answer “${missing.title}”. Every finished item needs that` : null;
}

/** What one answer does to the chosen tasks, and to which. */
async function effectOf(project: string, body: Schemas["AnswerAll"]) {
  const chosen = (await chosenIn(project, body)).filter(({ row }) => !row.is_gold);
  const says = ({ question_id, value }: Answers[number]) => {
    const wanted = JSON.stringify(value);
    return ({ card }: (typeof chosen)[number]) =>
      card.task.said.some(
        (s) => s.is_final && s.question_id === question_id && JSON.stringify(s.value) === wanted,
      );
  };
  const isSame = (t: (typeof chosen)[number]) =>
    t.row.state === "done" && body.answers.every((a) => says(a)(t));
  const same = chosen.filter(isSame);
  const why = body.finish === false ? null : await whyNot(project, body.answers);
  const first = why ? [] : chosen.filter(({ row }) => row.state === "todo" && !row.people.length);
  const corrected = chosen.filter(
    (t) => body.finish !== false && ["done", "review"].includes(t.row.state) && !isSame(t),
  );
  const left = chosen.length - same.length - first.length - corrected.length;
  return {
    tasks: [...first, ...corrected].map(({ row }) => row.id),
    effect: {
      ...{ matched: chosen.length, first: first.length, corrected: corrected.length },
      ...{ same: same.length, left, why },
    },
  };
}

on(
  "post",
  "/projects/{project_id}/areas/count",
  async ({ ids: [project], body }) => (await effectOf(project!, body)).effect,
);

on("post", "/projects/{project_id}/areas/label", async ({ ids: [project], body }) => {
  const { tasks, effect } = await effectOf(project!, body);
  const began_at = new Date().toISOString();
  const give: typeof answerWith = body.finish === false ? suggest : answerWith;
  await Promise.all(tasks.map((task) => give(project!, task, body.answers, began_at, BY_AREA)));
  return { ...effect, began_at, job: null };
});

on("post", "/projects/{project_id}/areas/undo", ({ body }) => ({
  changed: undoAllOf(body.since),
  job: null,
}));

type State = Schemas["TaskState"];
/** What can be done with many tasks here: from which states, and to which. The rest needs people. */
const EDITS: { [action in Schemas["TasksEdit"]["action"]]?: { from: State[]; to: State } } = {
  skip: { from: ["todo", "review"], to: "skipped" },
  accept: { from: ["review"], to: "done" },
  reopen: { from: ["done", "skipped"], to: "todo" },
  return: { from: ["review"], to: "todo" },
  send_to_review: { from: ["done"], to: "review" },
};

on("post", "/projects/{project_id}/tasks/edit", async ({ ids: [project], body }) => {
  const { action, reason, limit, user_ids: whose = [] } = body;
  const edit = EDITS[action];
  if (!edit) throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  const all = (await chosenIn(project!, body)).map(({ row }) => row);
  const fits = all.filter(
    (t) =>
      !t.is_gold &&
      edit.from.includes(t.state) &&
      (!whose.length || t.people.some((p) => whose.includes(p.user.id))),
  );
  const changed = limit ? fits.toSorted(() => Math.random() - 0.5).slice(0, limit) : fits;
  const left: Record<string, number> = {};
  for (const { is_gold, state } of all.filter((t) => !limit && !fits.includes(t)))
    left[is_gold ? "gold" : state] = (left[is_gold ? "gold" : state] ?? 0) + 1;
  const at = new Date().toISOString();
  for (const row of changed) {
    opened.tasks.delete(row.id);
    // What was skipped here is as it was before.
    if (action === "reopen") undo(row.id);
    if (row.state === edit.to) continue;
    await decide(row.id, {
      ...{ project: project!, stage: "review", state: edit.to, at },
      // The history has its own word for skipping for everybody.
      action: action === "skip" ? "set_aside" : action === "return" ? undefined : action,
      comment: reason ?? undefined,
    });
  }
  return { matched: limit ? changed.length : all.length, changed: changed.length, left, job: null };
});
