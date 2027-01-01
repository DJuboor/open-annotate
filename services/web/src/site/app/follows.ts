/** What follows from decisions about tasks: progress, groups that are left, and colors of the map. */
import type { Schemas } from "@/api/client";
import { fromBase64, toBase64 } from "@/map/bits";
import { STATE_NAMES } from "@/ui";
import { changedIn, decisionOn, isDecided } from "./decided";
import { answerTo, cardsOn, projectOf } from "./recording";
import { on } from "./server";

const get = async <T>(path: string, query?: URLSearchParams) => (await answerTo(path, query)) as T;

async function progressOf(project: string): Promise<Schemas["Progress"]> {
  const work = (await projectOf(project)).rows.filter((t) => !t.is_gold);
  const count = (state: Schemas["TaskState"]) => work.filter((t) => t.state === state).length;
  return {
    todo: count("todo"),
    review: count("review"),
    done: count("done"),
    skipped: count("skipped"),
    total: work.length,
  };
}

on("get", "/orgs/{org_id}/projects", async ({ ids: [org], query }) => {
  const all = await get<Schemas["ProjectOut"][]>(`/orgs/${org}/projects`, query);
  const changed = async (p: Schemas["ProjectOut"]) =>
    changedIn(p.id) ? { ...p, progress: await progressOf(p.id) } : p;
  return Promise.all(all.map(changed));
});

on("get", "/projects/{project_id}", async ({ ids: [id], query }) => ({
  ...(await get<Schemas["ProjectDetail"]>(`/projects/${id}`, query)),
  progress: await progressOf(id!),
}));

on("get", "/projects/{project_id}/stats", async ({ ids: [id], query }) => ({
  ...(await get<Schemas["ProjectStats"]>(`/projects/${id}/stats`, query)),
  progress: await progressOf(id!),
}));

async function tasksIn(project: string, doubt: string): Promise<Schemas["DoubtTask"][]> {
  const path = `/projects/${project}/doubts/tasks`;
  type Tasks = { items: Schemas["DoubtTask"][] };
  return (await get<Tasks>(path, new URLSearchParams({ doubt }))).items;
}
const isOpen = (t: Schemas["DoubtTask"]) => !isDecided(t.task_id);

on("get", "/projects/{project_id}/doubts/tasks", async ({ ids: [id], query }) => ({
  items: (await tasksIn(id!, query.get("doubt")!)).filter(isOpen),
  next: null,
}));

async function doubtsIn(project: string): Promise<Schemas["Doubts"]> {
  const all = await get<Schemas["Doubts"]>(`/projects/${project}/doubts`);
  const tasks = await Promise.all(all.doubts.map((d) => tasksIn(project, d.id)));
  const doubts = all.doubts.map((d, i) => ({ ...d, open: tasks[i]!.filter(isOpen).length }));
  const settled = tasks.flat().filter((t) => decisionOn(t.task_id)?.state === "done").length;
  const open = doubts.reduce((sum, d) => sum + d.open, 0);
  return { ...all, doubts, open, settled: all.settled + settled };
}

on("get", "/projects/{project_id}/doubts", ({ ids: [id] }) => doubtsIn(id!));

on("get", "/orgs/{org_id}/overview", async ({ ids: [org] }) => {
  const all = await get<Schemas["Overview"]>(`/orgs/${org}/overview`);
  const disputed = await Promise.all(
    all.disputed.map(async (d) => {
      if (!changedIn(d.project_id)) return [d];
      const { doubts, open } = await doubtsIn(d.project_id);
      const [first, ...more] = doubts.filter((one) => one.open);
      const { id: doubt_id, title } = first ?? {};
      return first
        ? [{ ...d, open, groups: more.length + 1, doubt_id: doubt_id!, title: title! }]
        : [];
    }),
  );
  return { ...all, disputed: disputed.flat() };
});

const AGREED = { settled: "Settled", one: "One answer" };

on("get", "/projects/{project_id}/map/layer", async ({ ids: [id], query }) => {
  const layer = await get<Schemas["MapLayer"]>(`/projects/${id}/map/layer`, query);
  if (!changedIn(id!) || !["state", "agreement", "answer"].includes(layer.by.split(":")[0]!))
    return layer;
  const [kind, question] = layer.by.split(":");
  const codes = fromBase64(layer.codes);
  const values = layer.values.map((v) => ({ ...v }));
  for (const { task, n } of cardsOn(await projectOf(id!), query.get("map_id")!)) {
    const decision = decisionOn(task.id);
    if (n === null || !decision) continue;
    const old = values[codes[n]!];
    const said = task.said.find((s) => s.question_id === question && !s.target);
    const isLabeled = task.state === "done" || task.state === "review";
    const first = isLabeled && (!old || old.value === "none") ? "one" : old?.value;
    const isSettled = decision.wasDisputed && !task.disputed;
    const agreement = task.state === "skipped" ? undefined : isSettled ? "settled" : first;
    const value = { state: task.state, agreement, answer: said && String(said.value) }[kind!];
    if (old) {
      old.count -= 1;
      if (old.differ && decision.wasDisputed) old.differ -= 1;
    }
    let code = values.findIndex((v) => v.value === value);
    if (code < 0 && value) {
      const name = said?.text ?? { ...AGREED, ...STATE_NAMES }[value as keyof typeof AGREED];
      const color = said?.color ?? null;
      code = values.push({ value, name, color, count: 0, differ: 0, also: null }) - 1;
    }
    codes[n] = code >= 0 ? code : 255;
    const now = values[code];
    if (now) {
      now.count += 1;
      if (task.disputed) now.differ = (now.differ ?? 0) + 1;
    }
  }
  return { ...layer, values, codes: toBase64(codes) };
});
