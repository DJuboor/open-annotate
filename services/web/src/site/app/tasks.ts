/** Work on tasks, one after the other or a page of them at a time. */
import type { Schemas } from "@/api/client";
import { MemoryTask } from "@/editor/memory";
import type { Label, Stage } from "@/editor/types";
import {
  changedIn,
  decide,
  isDecided,
  lookAt,
  opened,
  undo,
  whoIsHere,
  withLanes,
} from "./decided";
import { answerTo, projectOf, recorded } from "./recording";
import { on, Refused } from "./server";

type Workspace = Schemas["Workspace"];

/** What somebody finished here, the last one first. */
const finished: (Schemas["FinishedTask"] & { project_id: string })[] = [];

async function open(id: string): Promise<MemoryTask> {
  const known = opened.tasks.get(id);
  if (known) return known;
  const task = new MemoryTask(await lookAt(id));
  opened.tasks.set(id, task);
  return task;
}

/** Gives a task to whoever is here, with what the server prepares for that. */
async function take(id: string, stage: Stage = "annotate"): Promise<MemoryTask> {
  const now = await open(id);
  if (now.start.work?.stage === stage && !now.submitted) return now;
  const prepared = (await recorded(`tasks-${id.at(-1)}`))[`claim ${id}`] as Workspace | undefined;
  const start = isDecided(id) || !prepared ? await lookAt(id) : await withLanes(prepared);
  const { comments } = now.start;
  const work = {
    ...{ state: "active" as const, version: 0, active_ms: 0, seen: null, based_on: null },
    ...{ ...start.work, id: crypto.randomUUID(), stage },
  };
  const task = new MemoryTask({
    ...{ ...start, comments, work },
    others: stage === "annotate" ? [] : start.others,
  });
  opened.tasks.set(id, task);
  return task;
}

/** The work of whoever is here, or else what everybody made of it. */
on("get", "/tasks/{task_id}", async ({ ids: [id], query }) => {
  const mine = opened.tasks.get(id!);
  const now = await lookAt(id!);
  const stage = query.get("stage");
  // Somebody loaded the page again while they labeled it.
  if (stage === "annotate" && !mine?.start.work && now.task.state === "todo")
    return (await take(id!)).workspace();
  if (!mine?.start.work || (stage ? mine.start.work.stage !== stage : mine.submitted)) return now;
  const seen = mine.workspace();
  if (!mine.submitted) return seen;
  const { state } = now.task;
  const work = { ...seen.work!, state: state === "skipped" ? state : ("submitted" as const) };
  return { ...seen, task: { ...seen.task, state }, work, can_change: true };
});

on("post", "/tasks/{task_id}/claim", async ({ ids: [id], body }) =>
  (await take(id!, body?.stage)).workspace(),
);

/** Goes on with a finished task, which is a review for those who manage the project. */
on("post", "/tasks/{task_id}/change", async ({ ids: [id] }) => {
  const now = await open(id!);
  undoFinished(id!);
  const task = now.start.work ? now : await take(id!, "review");
  task.submitted = false;
  return task.workspace();
});

on("post", "/tasks/{task_id}/base/{assignment_id}", async ({ ids: [id, chosen] }) => {
  const { start } = await take(id!, "review");
  const { annotations } = start.others.find((s) => s.assignment_id === chosen)!;
  const work = { ...start.work!, version: 0, based_on: chosen! };
  const task = new MemoryTask({ ...start, annotations, work });
  opened.tasks.set(id!, task);
  return task.workspace();
});

// --- Finishing them -------------------------------------------------------------------------

async function finish(
  { start, labels }: MemoryTask,
  action: Schemas["FinishedTask"]["action"],
  comment?: string,
): Promise<void> {
  const { task, project, item, work } = start;
  const stage = work!.stage;
  const waits = stage === "annotate" && !!project.workflow.review_percent;
  const state = action === "skip" ? "skipped" : waits ? "review" : "done";
  const at = new Date().toISOString();
  const annotations = [...labels.values()] as unknown as Schemas["AnnotationOut"][];
  const { turns } = start;
  await decide(task.id, { project: project.id, stage, state, at, annotations, turns, comment });
  finished.unshift({
    ...{ id: work!.id, task_id: task.id, project_id: project.id, project_name: project.name },
    ...{ modality: item.modality, item_key: item.key, thumb_url: item.thumb_url ?? null },
    ...{ preview: null, stage: stage as "annotate", action, finished_at: at },
    review: state === "review" ? "open" : null,
  });
}

function undoFinished(task: string): void {
  undo(task);
  const at = finished.findIndex((f) => f.task_id === task);
  if (at >= 0) finished.splice(at, 1);
}

const ENDS = { submit: "submit", accept: "accept", skip: "skip" } as Record<
  string,
  Schemas["FinishedTask"]["action"]
>;
on("put", "/tasks/{task_id}/annotations", async ({ ids: [id], request }) => {
  await open(id!);
  return opened.answer(request);
});
for (const action of ["submit", "accept", "skip", "take-back"] as const) {
  on("post", `/tasks/{task_id}/${action}`, async ({ ids: [id], request }) => {
    const task = await open(id!);
    if (!task.start.work) throw new Refused(409, "not_yours", "Take this task first");
    const { reason } = (await request.clone().json()) as { reason?: string };
    const answer = await opened.answer(request);
    if (action === "take-back") undoFinished(id!);
    else if (task.submitted && answer.ok) await finish(task, ENDS[action]!, reason);
    return answer;
  });
}

on("post", "/tasks/{task_id}/release", ({ ids: [id] }) => {
  if (!opened.tasks.get(id!)?.version) opened.tasks.delete(id!);
  return undefined;
});

on("post", "/tasks/{task_id}/return", async ({ ids: [id], body }) => {
  const task = await open(id!);
  const { project, others } = task.start;
  const chosen = body.assignment_ids ?? [];
  const from = others.filter((s) => s.stage === "annotate").map((s) => s.assignment_id);
  task.submitted = true;
  await decide(id!, {
    ...{ project: project.id, stage: "review", state: "todo", at: new Date().toISOString() },
    ...{ comment: body.comment, returned: chosen.length ? chosen : from },
  });
  return { state: "todo" as const, problems: [] };
});

// --- Comments -------------------------------------------------------------------------------

/** Changes a comment, and how many the lists say there are. */
async function withComments(request: Request): Promise<Response> {
  const answer = await opened.answer(request);
  for (const { start } of opened.tasks.values()) {
    const { rows } = await projectOf(start.project.id);
    rows.find((t) => t.id === start.task.id)!.comment_count = start.comments.length;
  }
  return answer;
}

on("post", "/tasks/{task_id}/comments", async ({ ids: [id], request }) => {
  const { comments } = (await open(id!)).start;
  await withComments(request);
  return Object.assign(comments.at(-1)!, { author: await whoIsHere() });
});
on("get", "/tasks/{task_id}/comments", async ({ ids: [id] }) => (await open(id!)).start.comments);
on("patch", "/comments/{comment_id}", ({ request }) => withComments(request));
on("delete", "/comments/{comment_id}", ({ request }) => withComments(request));
on("post", "/tasks/{task_id}/comments/seen", () => undefined);

// --- Which task comes next ------------------------------------------------------------------

/** Tasks that wait for this, in the order in which people get them. */
async function waitingIn(project: string, stage: Stage): Promise<string[]> {
  const { rows } = await projectOf(project);
  const state = stage === "review" ? "review" : "todo";
  return rows
    .filter((t) => t.state === state && !t.is_gold && !isDecided(t.id))
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1))
    .map((t) => t.id);
}

on("post", "/projects/{project_id}/next", async ({ ids: [project], body }) => {
  const { stage = "annotate", skip_task_id: skip } = body;
  const next = (await waitingIn(project!, stage)).find((id) => id !== skip);
  return next ? (await take(next, stage)).workspace() : null;
});

on("post", "/projects/{project_id}/next-page", async ({ ids: [project], body }) => {
  const next = (await waitingIn(project!, "annotate")).slice(0, body.limit);
  return Promise.all(
    next.map(async (id) => {
      const { item, work, annotations } = (await take(id)).workspace();
      const { rows } = await projectOf(project!);
      return {
        ...{ task_id: id, work_id: work!.id, version: work!.version, based_on: work!.based_on },
        ...{ item_key: item.key, thumb_url: item.thumb_url ?? null, url: item.url },
        preview: rows.find((row) => row.id === id)!.preview,
        ...{ state: work!.state, was_returned: false, annotations },
      };
    }),
  );
});

on("post", "/projects/{project_id}/answers", ({ body }) =>
  Promise.all(
    body.tasks.map(async ({ task_id, upserts = [], deletes = [] }) => {
      const task = await take(task_id);
      for (const label of upserts) task.labels.set(label.id, label as unknown as Label);
      for (const id of deletes) task.labels.delete(id);
      task.version += 1;
      task.submitted = true;
      await finish(task, "submit");
      return { task_id, state: "done" as const, problems: [], error: null };
    }),
  ),
);

// --- What somebody did, and what is left for them -------------------------------------------

on("get", "/me/finished", ({ query }) => {
  const [project, stage, after] = ["project_id", "stage", "after"].map((name) => query.get(name));
  const all = finished.filter(
    (f) => (!project || f.project_id === project) && (!stage || f.stage === stage),
  );
  const from = after ? all.findIndex((f) => f.id === after) + 1 : 0;
  const items = all.slice(from, from + Number(query.get("limit") ?? 50));
  return { items, next: from + items.length < all.length ? items.at(-1)!.id : null };
});

on("get", "/me/work", async () =>
  Promise.all(
    ((await answerTo("/me/work")) as Schemas["MyWork"][]).map(async (mine) => {
      const [todo, review] = await Promise.all([
        waitingIn(mine.project_id, "annotate"),
        waitingIn(mine.project_id, "review"),
      ]);
      const submitted_today = finished.filter((f) => f.project_id === mine.project_id).length;
      const now = { ...mine, to_annotate: todo.length, to_review: review.length, submitted_today };
      if (!changedIn(mine.project_id)) return now;
      const { rows } = await projectOf(mine.project_id);
      const next = [...review, ...todo].slice(0, 6).map((id) => rows.find((t) => t.id === id)!);
      const up_next = next.map(({ thumb_url, preview }) => ({
        ...{ modality: mine.modality, thumb_url, preview },
      }));
      return { ...now, up_next };
    }),
  ),
);

on("get", "/me/tasks", async () =>
  [...opened.tasks.values()].flatMap(({ start, version, submitted }) => {
    if (!start.work || !version || submitted) return [];
    const { task, project, item, work } = start;
    return {
      ...{ task_id: task.id, project_id: project.id, project_name: project.name },
      ...{ modality: item.modality, item_key: item.key, thumb_url: item.thumb_url ?? null },
      ...{ preview: null, stage: work.stage as "annotate", returned: false },
      ...{ returned_because: null, since: new Date().toISOString() },
    };
  }),
);
