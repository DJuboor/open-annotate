/** What the app asks for beside its data. */
import type { Schemas } from "@/api/client";
import { answerTo } from "./recording";
import { on } from "./server";

on("put", "/me/clock", () => undefined);

/** Nothing runs in the background. What ran before the recording is listed. */
on("get", "/orgs/{org_id}/jobs", async ({ ids: [org], query }) => {
  const all = (await answerTo(`/orgs/${org}/jobs`)) as { items: Schemas["JobOut"][] };
  return query.has("active") ? { items: [], next: null } : all;
});

/** Smart select runs in the browser, with the model that the editors on the site use. */
on("get", "/browser-models", async () => {
  const models: Schemas["BrowserModel"][] = await fetch("models/models.json").then((r) => r.json());
  // The worker that loads them is in another folder.
  const whole = (address: string) => new URL(address, document.baseURI).href;
  return models.map((model) => ({
    ...model,
    files: Object.fromEntries(Object.entries(model.files).map(([name, at]) => [name, whole(at)])),
  }));
});

on("post", "/auth/logout", () => {
  window.location.assign("./");
  return undefined;
});
