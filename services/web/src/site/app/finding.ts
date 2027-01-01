/** The built-in finder, which has looked through everything already when this was recorded. */
import type { Schemas } from "@/api/client";
import { answerTo, recorded } from "./recording";
import { NEEDS_SERVER, on, Refused } from "./server";

const LOOKING = 4000; // milliseconds that it seems to take for a video
const AT_ONCE = 300; // and for a picture

/** When somebody asked about a video. */
const asked = new Map<string, number>();

type Finding = Schemas["FinderOut"];

const foundIn = async (task: string) =>
  (await recorded(`tasks-${task.at(-1)}`))[`found ${task}`] as Finding["annotations"] | undefined;

async function finding(task: string): Promise<Finding> {
  const about = (await answerTo(`/tasks/${task}/find`)) as Finding;
  const since = asked.get(task);
  if (since === undefined) return { ...about, state: "none" };
  const progress = (Date.now() - since) / LOOKING;
  return progress < 1
    ? { ...about, state: "looking", progress }
    : { ...about, state: "done", progress: 1, annotations: await foundIn(task) };
}

on("get", "/tasks/{task_id}/find", ({ ids: [id] }) => finding(id!));
on("post", "/tasks/{task_id}/find", ({ ids: [id] }) => {
  if (!asked.has(id!)) asked.set(id!, Date.now());
  return finding(id!);
});
on("delete", "/tasks/{task_id}/find", ({ ids: [id] }) => {
  asked.delete(id!);
  return undefined;
});

on("post", "/tasks/{task_id}/predict", async ({ ids: [id], body }) => {
  const annotations = await foundIn(id!);
  const { model_connection_id: finder } = (await answerTo(`/tasks/${id}/find`)) as Finding;
  if (!annotations || body.model_connection_id !== finder)
    throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  await new Promise((go) => setTimeout(go, AT_ONCE));
  return { annotations, latency_ms: AT_ONCE };
});

/** Words are known when a class has them as its name. Others need the model. */
on("post", "/tasks/{task_id}/words", async ({ ids: [id], body }) => {
  const found = (await foundIn(id!)) ?? [];
  const about = (await answerTo(`/tasks/${id}/find`)) as Finding;
  const { label_schema } = (await answerTo(`/tasks/${id}`)) as Schemas["Workspace"];
  const classes = new Map(label_schema.classes?.map((c) => [c.name.toLowerCase(), c.id]));
  const ids = body.words.map((word) => classes.get(word.toLowerCase()));
  if (ids.some((c) => !c) || body.model_connection_id !== about.model_connection_id)
    throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  await new Promise((go) => setTimeout(go, AT_ONCE));
  return {
    found: found.flatMap(({ class_id, data, confidence }): Schemas["FoundOut"][] => {
      const { x, y, w, h } = data as Record<"x" | "y" | "w" | "h", number>;
      const n = ids.indexOf(class_id);
      return n < 0 ? [] : [{ n, box: [x, y, w, h], confidence: confidence ?? 1 }];
    }),
    unknown: ids.flatMap((c, n) => (about.unknown.includes(c!) ? [n] : [])),
  };
});
