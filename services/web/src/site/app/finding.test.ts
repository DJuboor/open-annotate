import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./finding";
import { answer } from "./server";

const about = {
  model_connection_id: "m",
  finds: ["car"],
  unknown: ["dog"],
  seconds: 4,
  state: "done",
};
const found = [{ id: "1", class_id: "car", data: { x: 1, y: 2, w: 3, h: 4 }, confidence: 0.9 }];
const classes = [
  { id: "car", name: "Car" },
  { id: "dog", name: "Dog" },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const recording = {
    recorded_at: new Date().toISOString(),
    "/tasks/t1/find": about,
    "/tasks/t1": { label_schema: { classes } },
    "found t1": found,
  };
  vi.stubGlobal("fetch", async () => Response.json(recording));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ask = async (method: string, path: string, body?: object) => {
  const url = `http://localhost/api/v1${path}`;
  const answered = await answer(new Request(url, { method, body: body && JSON.stringify(body) }));
  return answered.status === 204 ? null : answered.json();
};

it("looks for a while in the demo, and then has what was found when it was recorded", async () => {
  expect((await ask("GET", "/tasks/t1/find")).state).toBe("none");
  await ask("POST", "/tasks/t1/find", {});
  vi.advanceTimersByTime(1000);
  expect(await ask("GET", "/tasks/t1/find")).toMatchObject({ state: "looking", progress: 0.25 });
  vi.advanceTimersByTime(4000);
  expect(await ask("GET", "/tasks/t1/find")).toMatchObject({ state: "done", annotations: found });
  const picture = { model_connection_id: "m", task: "detect" };
  expect((await ask("POST", "/tasks/t1/predict", picture)).annotations).toEqual(found);
  const other = await ask("POST", "/tasks/t1/predict", { ...picture, model_connection_id: "x" });
  expect(other.code).toBe("not_in_demo");
});

it("knows the names of classes in the demo, and no other words", async () => {
  const words = (...names: string[]) =>
    ask("POST", "/tasks/t1/words", { model_connection_id: "m", words: names });
  const box = [1, 2, 3, 4];
  expect(await words("Dog", "car")).toEqual({
    found: [{ n: 1, box, confidence: 0.9 }],
    unknown: [0],
  });
  expect((await words("van")).code).toBe("not_in_demo");
});
