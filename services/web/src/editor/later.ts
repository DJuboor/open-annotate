/**
 * Work that was closed or finished while the server could not be reached. The journal has it, and
 * it is sent when the app starts, when the connection is back, and before the next task is taken,
 * so that a task that is done never comes again. One run at a time.
 */
import { createStore } from "zustand/vanilla";
import { ApiError, api, http, isAway, queries, refresh } from "@/api/client";
import { messageOf, toast } from "@/ui";
import { type Entry, type Finish, Journal, leftBehind } from "./journal";
import { EditorSession, isOpenHere } from "./session";

const AGAIN = 10_000;

/** The tasks that are finished here and that the server does not know about yet. */
export const waiting = createStore<ReadonlySet<string>>()(() => new Set());

let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(act: () => Promise<T>): Promise<T> {
  const mine = turn.then(act);
  turn = mine.catch(() => {});
  return mine;
}

/** Several people can use one browser, and nobody may finish the work of somebody else. */
export const whoIsHere = (): string | undefined =>
  queries.getQueryData<{ id: string }>(api.queryOptions("get", "/me", {}).queryKey)?.id;

let timer: ReturnType<typeof setTimeout> | undefined;

/** Sends what the server does not have yet. Never fails: what cannot be sent now is sent later. */
export const sendLeftBehind = (): Promise<void> => inTurn(sendAll);

async function sendAll(): Promise<void> {
  clearTimeout(timer);
  let person = whoIsHere();
  for (const entry of await leftBehind()) {
    if (isOpenHere(entry.taskId)) continue;
    try {
      if (!entry.finish) {
        await save(entry);
        continue;
      }
      person = (await http.GET("/me")).data!.id;
      if (person === entry.finish.by) await finish(entry, entry.finish);
    } catch (error) {
      // Still offline, or the task is gone. The journal forgets labels after a month.
      if (!isAway(error)) continue;
      timer = setTimeout(sendLeftBehind, AGAIN);
      break;
    }
  }
  const left = (await leftBehind()).filter((e) => e.finish && e.finish.by === person);
  waiting.setState(new Set(left.map((e) => e.taskId)), true);
}

async function save({ taskId, stage }: Entry): Promise<void> {
  const { data } = await http.GET("/tasks/{task_id}", {
    params: { path: { task_id: taskId }, query: { stage } },
  });
  const session = new EditorSession(data!);
  await session.restore();
  await session.close();
}

const DONE = ["already_done", "already_submitted", "already_skipped"];

async function finish({ id, taskId, stage, changes }: Entry, kept: Finish): Promise<void> {
  const params = { path: { task_id: taskId } };
  const say = (what: string) => toast(`“${kept.name}” ${what}`, undefined, "bad");
  let session: EditorSession | null = null;
  try {
    // It is theirs again when they gave it back in the meantime and nobody else has it.
    const { data } = await http.POST("/tasks/{task_id}/claim", { params, body: { stage } });
    session = new EditorSession(data!);
    const { problems, waits } = await session.finishLater(kept);
    if (waits) throw new ApiError(0, "offline", "");
    if (problems.length)
      say(`could not be submitted: ${problems[0]!.message}. It is on your start page`);
    void refresh("/projects/{project_id}", "/me/work", "/me/tasks", "/me/finished");
  } catch (error) {
    if (isAway(error)) throw error;
    const isDone = error instanceof ApiError && DONE.includes(error.code);
    const isSent = isDone && (await hasAll({ id, taskId, stage, changes }));
    // What is left are labels, which come back when somebody opens the task.
    await new Journal(id, taskId, stage).write(isSent ? new Map() : changes);
    if (!isDone) say(`could not be submitted: ${messageOf(error)}`);
    else if (!isSent) say("was finished in another tab already, without your last changes");
  } finally {
    await session?.close();
  }
}

/** Whether finished work has these labels: it was sent, and only the answer never arrived. */
async function hasAll({ taskId, stage, changes }: Omit<Entry, "savedAt">): Promise<boolean> {
  const { data } = await http.GET("/tasks/{task_id}", {
    params: { path: { task_id: taskId }, query: { stage } },
  });
  const there = new Set(data!.annotations.map((label) => label.id));
  return [...changes].every(([id, label]) => there.has(id) === !!label);
}

/**
 * Has finished work back before it was sent, to go on with it. False when nothing waits any more.
 */
export const recall = (session: EditorSession): Promise<boolean> =>
  inTurn(async () => {
    const was = await session.recall();
    const { id } = session.state.workspace.task;
    if (was) waiting.setState(new Set([...waiting.getState()].filter((i) => i !== id)), true);
    return was;
  });
