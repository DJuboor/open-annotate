import { expect, it } from "vitest";
import { search } from "./combobox";

/** Given a name that starts with all that was typed, it comes before one with the same first word. */
it("finds first what starts with all that was typed", () => {
  const options = ["Dolly in", "Dolly out", "Truck, then dolly out"].map((text) => ({ text }));
  const found = (typed: string) => search(options, typed).map((o) => o.text);
  expect(found("dolly o")).toEqual(["Dolly out", "Dolly in", "Truck, then dolly out"]);
  expect(found("dolly")).toEqual(["Dolly in", "Dolly out", "Truck, then dolly out"]);
});
