import { afterEach, expect, it, vi } from "vitest";
import { openTask, takeNext } from "./queue";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const nothing = (headers = {}) => new Response(null, { status: 204, headers });
const beingAdded = () => nothing({ "Retry-After": "1" });

/** Answers one request after the other, and says how many there were. */
function answering(...answers: Response[]) {
  const ask = vi.fn(async () => answers.shift()!);
  vi.stubGlobal("fetch", ask);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return ask;
}

it("waits for the tasks of a new project, and says at the end that nothing is left", async () => {
  const ask = answering(beingAdded(), Response.json({ task: { id: "first" } }), nothing());
  const next = takeNext("p", "annotate", undefined, () => true);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(900);
  expect(ask).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(200);
  expect(await next).toMatchObject({ task: { id: "first" } });
  expect(await takeNext("p", "annotate", undefined, () => true)).toBeNull();
});

it("takes no task for somebody who left while tasks were being added", async () => {
  const ask = answering(beingAdded());
  let here = true;
  const next = takeNext("p", "annotate", undefined, () => here);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(500);
  here = false;
  await vi.advanceTimersByTimeAsync(5000);
  expect(await next).toBeNull();
  expect(ask).toHaveBeenCalledOnce();
});

it("takes a task at once for somebody who comes to review it, and shows it when another has it", async () => {
  const waiting = () => Response.json({ task: { id: "t", state: "review" }, work: null });
  const ask = answering(waiting(), Response.json({ task: { id: "t" }, work: { id: "mine" } }));
  expect(await openTask("t", "review")).toMatchObject({ work: { id: "mine" } });
  expect(ask).toHaveBeenCalledTimes(2);
  answering(waiting(), Response.json({ code: "taken", message: "No" }, { status: 409 }));
  expect((await openTask("t", "review")).work).toBeNull();
});

it("takes an own task again that nobody began, for what was suggested since, and no other", async () => {
  const own = (version: number, state = "active") =>
    Response.json({ task: { id: "t" }, work: { stage: "annotate", state, version } });
  const ask = answering(own(0), Response.json({ task: { id: "t" }, annotations: ["new"] }));
  expect(await openTask("t")).toMatchObject({ annotations: ["new"] });
  expect(ask).toHaveBeenCalledTimes(2);
  for (const answer of [own(1), own(0, "returned")]) {
    const asked = answering(answer);
    expect(await openTask("t")).toMatchObject({ task: { id: "t" } });
    expect(asked).toHaveBeenCalledOnce();
  }
});
