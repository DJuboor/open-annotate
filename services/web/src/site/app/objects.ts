/** Objects that a model found, which people check one by one. */
import type { Schemas } from "@/api/client";
import { answerTo, recorded } from "./recording";
import { on } from "./server";

type Found = Schemas["FoundObjectOut"];
type Verdict = NonNullable<Schemas["DecideIn"]["verdict"]>;

/** What somebody said about each of them. */
const said = new Map<string, Verdict>();

const foundIn = async (project: string, classId: string) =>
  ((await recorded(project)).objects as Record<string, Found[]>)[classId] ?? [];

on("get", "/projects/{project_id}/objects", async ({ ids: [id] }) => {
  const all = (await answerTo(`/projects/${id}/objects`)) as Schemas["FoundObjects"];
  const counted = all.classes.map(async (c) => {
    const now = { ...c };
    for (const object of await foundIn(id!, c.class_id)) {
      const verdict = said.get(object.id);
      if (!verdict) continue;
      now.left -= 1;
      now[verdict] += 1;
    }
    return now;
  });
  return { ...all, classes: await Promise.all(counted), computed_at: new Date().toISOString() };
});

on("post", "/projects/{project_id}/objects/next", async ({ ids: [id], body }) => {
  const all = await foundIn(id!, body.class_id);
  const left = all.filter((o) => !said.has(o.id) && !body.besides?.includes(o.id));
  return left.slice(0, body.limit);
});

on("post", "/projects/{project_id}/objects/decide", ({ body }) => {
  for (const id of body.ids) {
    if (body.verdict) said.set(id, body.verdict);
    else said.delete(id);
  }
  return { gone: [], at: new Date().toISOString() };
});
