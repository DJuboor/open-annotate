/**
 * Labeling one task after another. While somebody works on a task the next one is already
 * taken and its file loaded, so submitting shows it at once.
 */
import { createStore } from "zustand/vanilla";
import { http, offline, refresh } from "@/api/client";
import { authorsIn } from "./authors";
import { loadPicture } from "./canvas/picture";
import { sendLeftBehind, waiting } from "./later";
import type { Dispute } from "./review/versions";
import type { Stage, Workspace } from "./types";

interface Ahead {
  projectId: string;
  stage: Stage;
  after: string;
  taken: number;
  workspace: Promise<Workspace | null>;
}

const FRESH = 20 * 60_000; // links to files and the reservation last longer than this

let ahead: Ahead | null = null;
/** The task that comes next, once it is taken, for editors that can prepare something for it. */
export const upcoming = createStore<Workspace | null>()(() => null);
/** A task that was just taken and is about to be opened, so opening it needs no request. */
let handed: Workspace | null = null;

/** Asks for work again while tasks are being added, as long as `waits` says that somebody waits. */
export async function onceAdded<T extends { response: Response }>(
  ask: () => Promise<T>,
  waits: () => boolean,
): Promise<T> {
  for (;;) {
    const answer = await ask();
    const seconds = Number(answer.response.headers.get("Retry-After"));
    if (!seconds || !waits()) return answer;
    await new Promise((done) => setTimeout(done, seconds * 1000));
    if (!waits()) return answer;
  }
}

async function take(
  projectId: string,
  stage: Stage,
  skip?: string,
  waits = () => false,
): Promise<Workspace | null> {
  // What is finished here is still open for the server, which would give it out again.
  await sendLeftBehind();
  if (waiting.getState().size) throw offline();
  const { data } = await onceAdded(
    () =>
      http.POST("/projects/{project_id}/next", {
        params: { path: { project_id: projectId } },
        body: { stage, skip_task_id: skip ?? null },
      }),
    waits,
  );
  return data ?? null;
}

const asked = new WeakMap<Workspace, Promise<Dispute[]>>();
/** What several people said differently about a task, or null where they are not compared. */
export function disputesOf(workspace: Workspace): Promise<Dispute[] | null> {
  const { task, work, others } = workspace;
  if (work?.stage === "annotate" || authorsIn(others).length < 2) return Promise.resolve(null);
  let found = asked.get(workspace);
  if (!found) {
    const path = { params: { path: { task_id: task.id } } };
    found = http.GET("/tasks/{task_id}/disputes", path).then(({ data }) => data!);
    asked.set(workspace, found);
  }
  return found;
}

/** Loads the file of a task before somebody opens it, so that it is there at once. */
async function warm(workspace: Workspace): Promise<void> {
  const { item } = workspace;
  const { url, thumb_url, modality } = item;
  void disputesOf(workspace).catch(() => {});
  if (!url) return;
  if (thumb_url) void loadPicture(thumb_url).catch(() => {});
  if (modality === "image") await loadPicture(url);
  if (modality === "video") (await import("./video/player")).Player.prepare(url);
  if (modality === "document") (await import("./document/pages")).Pages.prepare(url, item);
  if (modality === "volume") await (await import("./volume/copy")).Volume.open(url);
  if (modality === "pointcloud") (await import("./pointcloud/scans")).prepareScans(url);
  if (modality === "series") (await import("./series/copy")).prepareCopy(url);
}

/** Takes the task after this one, unless that already happened. */
export function prepareNext(projectId: string, stage: Stage, current: string): void {
  if (ahead?.after === current && ahead.stage === stage) return;
  const workspace = take(projectId, stage, current);
  ahead = { projectId, stage, after: current, taken: Date.now(), workspace };
  workspace.then(
    (next) => {
      if (next) warm(next).catch(() => {}); // the editor tries again, and says what is wrong
      upcoming.setState(next, true);
    },
    () => {
      ahead = null;
    },
  );
}

/**
 * Returns the next task, or null when nothing is left to do.
 *
 * @param waits Asked while tasks are being added: whether somebody waits for the first of them.
 */
export async function takeNext(
  projectId: string,
  stage: Stage,
  after?: string,
  waits?: () => boolean,
): Promise<Workspace | null> {
  const ready = ahead;
  ahead = null;
  let next: Workspace | null = null;
  if (ready && ready.projectId === projectId && ready.stage === stage && ready.after === after) {
    if (Date.now() - ready.taken < FRESH) next = await ready.workspace.catch(() => null);
  }
  // Nothing was left a while ago, but somebody may have sent work back since.
  next ??= await take(projectId, stage, undefined, waits);
  handed = next;
  return next;
}

/** Gives back the task that was taken ahead, when somebody stops working. */
export async function stopQueue(): Promise<void> {
  const left = ahead;
  ahead = null;
  const workspace = await left?.workspace.catch(() => null);
  // Only what came from the queue. Work that was assigned or sent back stays theirs.
  if (!workspace?.work || workspace.work.state !== "active" || workspace.work.version > 0) return;
  await http
    .POST("/tasks/{task_id}/release", {
      params: { path: { task_id: workspace.task.id } },
      body: { stage: workspace.work.stage },
      keepalive: true,
    })
    .then(
      () => refresh("/me/work"),
      () => {},
    );
}
// Closing the window is leaving, too.
window.addEventListener("pagehide", () => void stopQueue());

/** Those whose labels a reviewer chose to start from. They stay as they are. */
const chosen = new WeakSet<Workspace>();
export const areChosen = (workspace: Workspace): boolean => chosen.has(workspace);

export function handOver(workspace: Workspace, isChosen = false): void {
  handed = workspace;
  if (isChosen) chosen.add(workspace);
}

/**
 * Opens a task: the one that was just handed over, or from the server. Who comes to review it
 * takes it at once, unless somebody else has it: then they can look at it.
 */
export async function openTask(taskId: string, stage?: Stage): Promise<Workspace> {
  const ready = handed;
  handed = null;
  if (ready?.task.id === taskId && (!stage || ready.work?.stage === stage)) return ready;
  await sendLeftBehind(); // it may be this one
  const { data } = await http.GET("/tasks/{task_id}", {
    params: { path: { task_id: taskId }, query: { stage } },
  });
  const { work, task } = data!;
  // Begun only by looking at it, so it starts again, from suggestions that came in the meantime.
  const isUntouched =
    work?.stage === "annotate" && !work.version && ["active", "assigned"].includes(work.state);
  if (!isUntouched && (stage !== "review" || work || task.state !== "review")) return data!;
  const body = { stage: work?.stage ?? stage };
  return http.POST("/tasks/{task_id}/claim", { params: { path: { task_id: taskId } }, body }).then(
    (taken) => taken.data!,
    () => data!,
  );
}
