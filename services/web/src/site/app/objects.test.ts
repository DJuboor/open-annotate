import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./objects";
import { answer } from "./server";

const counts = { right: 2, wrong: 0, other: 0 };
const recording = {
  recorded_at: new Date().toISOString(),
  "/projects/p/objects": {
    classes: [
      { class_id: "car", left: 3, ...counts },
      { class_id: "bus", left: 0, ...counts },
    ],
  },
  objects: { car: [{ id: "1" }, { id: "2" }, { id: "3" }] },
};

beforeEach(() => vi.stubGlobal("fetch", async () => Response.json(recording)));
afterEach(() => vi.unstubAllGlobals());

const ask = async (method: string, path: string, body?: object) => {
  const url = `http://localhost/api/v1/projects/p/objects${path}`;
  return (await answer(new Request(url, { method, body: body && JSON.stringify(body) }))).json();
};
const next = async (...besides: string[]) =>
  (await ask("POST", "/next", { class_id: "car", limit: 60, besides })).map(
    (o: { id: string }) => o.id,
  );

it("counts in the demo what somebody checked, and brings back what they take back", async () => {
  expect(await next("2")).toEqual(["1", "3"]);
  await ask("POST", "/decide", { ids: ["1", "2"], verdict: "wrong" });
  await ask("POST", "/decide", { ids: ["2"], verdict: null });
  expect(await next()).toEqual(["2", "3"]);
  const { classes } = await ask("GET", "");
  expect(classes).toEqual([
    { class_id: "car", left: 2, right: 2, wrong: 1, other: 0 },
    { class_id: "bus", left: 0, ...counts },
  ]);
});
