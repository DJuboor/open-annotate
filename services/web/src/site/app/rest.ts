/** What the app asks for beside its data. */
import type { Schemas } from "@/api/client";
import { models } from "../demo/models";
import { itemsWith } from "./filters";
import { answerTo } from "./recording";
import { on } from "./server";

on("put", "/me/clock", () => undefined);

/** Links for others lead to where the demo is. */
on("get", "/auth/status", async () => ({
  ...((await answerTo("/auth/status")) as Schemas["AuthStatus"]),
  public_url: window.location.origin,
}));

/** Nothing runs in the background. What ran before the recording is listed. */
on("get", "/orgs/{org_id}/jobs", async ({ ids: [org], query }) => {
  const all = (await answerTo(`/orgs/${org}/jobs`)) as { items: Schemas["JobOut"][] };
  return query.has("active") ? { items: [], next: null } : all;
});

/** What a new project shows its label schema with. */
on("post", "/datasets/{dataset_id}/items/example", async ({ ids: [dataset], query, body }) => {
  const items = await itemsWith(dataset!, body);
  const item = items[Number(query.get("skip")) % items.length];
  return item ? ((await answerTo(`/items/${item.id}`)) as Schemas["ItemView"]) : null;
});

/** Smart select and following run in the browser, with the models of the editors on the site. */
on("get", "/browser-models", models);

/** Recordings here are short enough for the browser to read them itself. */
on("get", "/tasks/{task_id}/sound", () => new Response(null, { status: 404 }));

on("post", "/auth/logout", () => {
  window.location.assign("./");
  return undefined;
});
