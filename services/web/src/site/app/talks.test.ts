/** Given the recording of an installation, one conversation can be held although no model is there. */
import { beforeEach, expect, test, vi } from "vitest";
import { Talk } from "@/editor/talk/talk";
import type { Workspace } from "@/editor/types";

vi.hoisted(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
});

import { EditorSession } from "@/editor/session";
import { opened } from "./decided";
import { answer } from "./server";
import "./talks";

const TOPIC = "Ask for a raise";
const said = (message: string) => ({
  message,
  responses: [
    { id: "a", content: `To “${message}” a long answer, with all that there is to say` },
    { id: "b", content: "Short" },
  ],
});
const TALKS = { [TOPIC]: [said("How?"), said("And then?")] };

/** Opens a task about a topic, as somebody who talks about it. */
function hold(topic: string): Talk {
  const workspace = {
    ...{ task: { id: "t", state: "todo", round: 1 }, project: { id: "p", workflow: {} } },
    item: { id: "i", key: "one", modality: "chat", content: { topic }, metadata: {} },
    work: { id: topic, stage: "annotate", state: "active", version: 0, active_ms: 0 },
    ...{ label_schema: { questions: [] }, annotations: [], others: [], comments: [], turns: [] },
  } as unknown as Workspace;
  opened.add({ id: "p" } as never, workspace);
  const talk = new Talk(new EditorSession(workspace), 2);
  talk.start();
  return talk;
}

beforeEach(() => {
  vi.stubGlobal("fetch", (asked: Request | string) =>
    asked instanceof Request
      ? answer(asked)
      : Promise.resolve(
          Response.json({ recorded_at: new Date().toISOString(), talks: TALKS }, { status: 200 }),
        ),
  );
});

test("each message waits in the field, and both answers to it arrive bit by bit", async () => {
  const talk = hold(TOPIC);
  await vi.waitFor(() => expect(talk.state.draft).toBe("How?"));
  const seen = new Set<string>();
  talk.store.subscribe((s) => seen.add(s.turns[0]?.responses[0]?.content ?? ""));
  await talk.send();
  const [turn] = talk.state.turns;
  expect(turn!.responses.map((r) => [r.state, r.content])).toEqual(
    TALKS[TOPIC]![0]!.responses.map((r) => ["done", r.content]),
  );
  expect(seen.size, "the long one comes in pieces").toBeGreaterThan(4);
  await vi.waitFor(() => expect(talk.state.draft).toBe("And then?"));
  // What only waits there does not keep anybody from submitting.
  expect(await talk.session.beforeSubmit?.()).toBeUndefined();

  await talk.send();
  await vi.waitFor(() => expect(talk.state.suggested).toMatchObject({ message: null }));
  expect(talk.state.suggested!.note).toMatch(/submit/);
  expect(opened.tasks.get("t")!.workspace().turns).toHaveLength(2);
  talk.close();
});

test("own words are kept, and the page says that nothing can answer them", async () => {
  const talk = hold(TOPIC);
  await vi.waitFor(() => expect(talk.state.suggested?.message).toBe("How?"));
  talk.type("What is the weather?");
  await talk.send();
  expect(talk.state).toMatchObject({ draft: "What is the weather?", turns: [] });
  await vi.waitFor(() => expect(talk.state.suggested?.note).toBe(talk.state.problem));
  talk.takeSuggested();
  expect(talk.state.draft).toBe("How?");
  talk.close();
});

test("a topic without known answers says so before anybody writes", async () => {
  const talk = hold("Mend a bicycle");
  await vi.waitFor(() => expect(talk.state.suggested).toMatchObject({ message: null }));
  expect(talk.state.suggested!.note).toMatch(/Not in the demo/);
  expect(talk.state.draft).toBe("");
  talk.close();
});
