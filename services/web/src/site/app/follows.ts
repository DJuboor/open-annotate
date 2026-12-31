/** What follows from decisions about tasks: progress, groups that are left, and colors of the map. */
import type { Schemas } from "@/api/client";
import { fromBase64, toBase64 } from "@/map/bits";
import { changedIn, isDecided } from "./decided";
import { answerTo, projectOf } from "./recording";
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
  const { items } = await get<{ items: Schemas["DoubtTask"][] }>(
    path,
    new URLSearchParams({ doubt }),
  );
  return items.filter((t) => !isDecided(t.task_id));
}

on("get", "/projects/{project_id}/doubts/tasks", async ({ ids: [id], query }) => ({
  items: await tasksIn(id!, query.get("doubt")!),
  next: null,
}));

async function doubtsIn(project: string): Promise<Schemas["Doubts"]> {
  const all = await get<Schemas["Doubts"]>(`/projects/${project}/doubts`);
  const doubts = await Promise.all(
    all.doubts.map(async (d) => ({ ...d, open: (await tasksIn(project, d.id)).length })),
  );
  const open = doubts.reduce((sum, d) => sum + d.open, 0);
  return { ...all, doubts, open, settled: all.settled + all.open - open };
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

on("get", "/projects/{project_id}/map/layer", async ({ ids: [id], query }) => {
  const layer = await get<Schemas["MapLayer"]>(`/projects/${id}/map/layer`, query);
  const [kind, question] = layer.by.split(":");
  if (!["state", "agreement", "answer"].includes(kind!) || !changedIn(id!)) return layer;
  const codes = fromBase64(layer.codes);
  const values = layer.values.map((v) => ({ ...v }));
  for (const { task, n } of (await projectOf(id!)).cards) {
    if (n === null || !isDecided(task.id)) continue;
    const said = task.said.find((s) => s.question_id === question && !s.target)?.value;
    const now = kind === "state" ? task.state : kind === "answer" ? said : "settled";
    const code = values.findIndex((v) => v.value === String(now));
    const before = values[codes[n]!];
    if (before) before.count -= 1;
    if (before?.differ) before.differ -= 1;
    if (code >= 0) values[code]!.count += 1;
    codes[n] = code >= 0 ? code : 255;
  }
  return { ...layer, values, codes: toBase64(codes) };
});
