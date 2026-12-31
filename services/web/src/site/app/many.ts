/** Decisions about many tasks at once: settling where people differ, and one answer for an area. */
import type { Schemas } from "@/api/client";
import { decide, lookAt, opened, undo, undoAllOf } from "./decided";
import { tasksWith } from "./filters";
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

async function answerWith(project: string, task: string, answers: Answers, at: string) {
  opened.tasks.delete(task);
  const annotations = answers.length ? await withAnswers(task, answers) : undefined;
  await decide(task, { project, stage: "review", state: "done", at, annotations });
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
  const first = chosen.filter(({ row }) => row.state === "todo" && !row.people.length);
  const corrected = chosen.filter(
    (t) => body.finish !== false && ["done", "review"].includes(t.row.state) && !isSame(t),
  );
  const left = chosen.length - same.length - first.length - corrected.length;
  return {
    tasks: [...first, ...corrected].map(({ row }) => row.id),
    effect: {
      ...{ matched: chosen.length, first: first.length, corrected: corrected.length },
      ...{ same: same.length, left, why: null },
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
  if (body.finish !== false)
    await Promise.all(tasks.map((task) => answerWith(project!, task, body.answers, began_at)));
  return { ...effect, began_at, job: null };
});

on("post", "/projects/{project_id}/areas/undo", ({ body }) => ({
  changed: undoAllOf(body.since),
  job: null,
}));

/** Skipping tasks, opening them again and accepting them. The rest needs other people. */
on("post", "/projects/{project_id}/tasks/edit", async ({ ids: [project], body }) => {
  const { action } = body;
  if (action !== "skip" && action !== "accept" && action !== "reopen")
    throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  const chosen = (await chosenIn(project!, body)).map(({ row }) => row);
  const at = new Date().toISOString();
  for (const { id } of chosen) {
    opened.tasks.delete(id);
    if (action === "reopen") undo(id);
    else {
      const state = action === "skip" ? "skipped" : "done";
      await decide(id, { project: project!, stage: "review", state, at });
    }
  }
  return { matched: chosen.length, changed: chosen.length, left: {}, job: null };
});
