/** The log of what people changed, with its filters. */
import type { Schemas } from "@/api/client";
import { answerTo } from "./recording";
import { on } from "./server";

type Log = { items: Schemas["AuditEventOut"][]; next: string | null };

on("get", "/orgs/{org_id}/audit", async ({ ids: [org], query }) => {
  // Events do not say themselves in which project they were.
  const project_id = query.get("project_id") ?? "";
  const log = await answerTo(`/orgs/${org}/audit`, new URLSearchParams({ project_id }));
  const actions = query.getAll("action");
  const [actor, since, until] = ["actor_id", "since", "until"].map((name) => query.get(name));
  const items = ((log as Log | undefined)?.items ?? []).filter(
    (e) =>
      (!actions.length || actions.includes(e.action)) &&
      (!actor || e.actor_id === actor) &&
      (!since || Date.parse(e.created_at) >= Date.parse(since)) &&
      (!until || Date.parse(e.created_at) < Date.parse(until)),
  );
  return { items: items.slice(0, Number(query.get("limit") ?? 100)), next: null };
});
