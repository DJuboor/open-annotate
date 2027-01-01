/** The models that run in the browser of a visitor, which are files of this site. */
import type { Schemas } from "@/api/client";

export async function models(): Promise<Schemas["BrowserModel"][]> {
  const found: Schemas["BrowserModel"][] = await fetch("models/models.json").then((r) => r.json());
  // The workers that load them are in another folder.
  const whole = (address: string) => new URL(address, document.baseURI).href;
  return found.map((model) => ({
    ...model,
    files: Object.fromEntries(Object.entries(model.files).map(([name, at]) => [name, whole(at)])),
  }));
}
