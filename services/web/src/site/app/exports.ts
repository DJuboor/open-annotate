/** What an export would hold. Each format was recorded once, with what the page chooses first. */
import type { Schemas } from "@/api/client";
import { type InProject, projectOf } from "./recording";
import { NEEDS_SERVER, on, Refused } from "./server";

type Options = Schemas["ExportOptions"] | undefined;

const recordedIn = async <T>(project: string, key: string): Promise<T> => {
  const answers = await projectOf(project);
  if (!(key in answers)) throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  return answers[key] as T;
};

/** How many tasks somebody chose. */
function chosen({ rows }: InProject, options: Options): number {
  const { states = ["done"], batch_ids = [], finished_since, finished_until } = options ?? {};
  return rows.filter(
    (t) =>
      !t.is_gold &&
      states.includes(t.state) &&
      (!batch_ids.length || batch_ids.includes(t.batch_id ?? "")) &&
      (!finished_since || Date.parse(t.completed_at ?? "") >= Date.parse(finished_since)) &&
      (!finished_until || Date.parse(t.completed_at ?? "") < Date.parse(finished_until)),
  ).length;
}

on("post", "/projects/{project_id}/exports/preview", async ({ ids: [id], body }) => {
  const usual = await recordedIn<Schemas["ExportPreview"]>(id!, `export ${body.format}`);
  const items = chosen(await projectOf(id!), body.options);
  const share = usual.items ? items / usual.items : 0;
  const some = (n: number) => Math.round(n * share);
  return {
    ...usual,
    items,
    checked: some(usual.checked),
    labels: some(usual.labels),
    answers: some(usual.answers),
    bytes: some(usual.bytes),
    media_bytes: some(usual.media_bytes),
  };
});

on("post", "/projects/{project_id}/exports/keep-together", ({ ids: [id] }) =>
  recordedIn<Schemas["Choice"][]>(id!, "shared"),
);

on("post", "/projects/{project_id}/exports/splits", async ({ ids: [id], body }) => {
  const { splits = [], keep_together = null } = body.options ?? {};
  const key = `parts ${Math.max(splits.length, 2)} ${keep_together}`;
  const usual = await recordedIn<Schemas["Fairness"]>(id!, key);
  const items = chosen(await projectOf(id!), body.options);
  const total = usual.parts.reduce((sum, p) => sum + p.items, 0);
  const parts = splits.map(({ name, share }, i) => {
    const { items: usually = 0, groups = 0 } = usual.parts.find((p) => p.name === name) ?? {};
    // Things that stay together make a part larger or smaller than its share.
    const n =
      share === (splits.length > 2 ? [0.8, 0.1, 0.1] : [0.8, 0.2])[i]
        ? (usually * items) / total
        : items * share;
    return { name, items: Math.round(n), groups: Math.round((groups * n) / (usually || 1)) };
  });
  return { ...usual, parts };
});
