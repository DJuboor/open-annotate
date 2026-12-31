import { describe, expect, it } from "vitest";
import type { Schemas } from "@/api/client";
import { MemoryServer } from "./memory";
import { thingsIn } from "./same";
import { EditorSession } from "./session";
import type { Workspace } from "./types";

const SCHEMA = {
  classes: [
    { id: "person", name: "Person", color: "#2563EB", kinds: ["span"] },
    { id: "place", name: "Place", color: "#2563EB", kinds: ["span"] },
  ],
  relations: [
    { id: "same_as", name: "same as", means: "same", source: ["person"], target: ["person"] },
    { id: "born_in", name: "born in", source: ["person"], target: ["place"] },
    { id: "died_in", name: "died in", source: ["person"], target: ["place"] },
  ],
};

/** Work on a text with four mentions of people and one place. */
function open() {
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Facts", instructions: "", workflow: {} },
      item: {
        id: "i",
        key: "a.txt",
        modality: "text",
        content: { text: "Ada she her Ada London" },
      },
      response_order: [],
      former_parts: [],
      label_schema: SCHEMA,
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const mention = (class_id: string, start: number, end: number) =>
    session.add({ class_id, kind: "span", data: { start, end } });
  const people = [mention("person", 0, 3), mention("person", 4, 7), mention("person", 8, 11)];
  const [ada, she, her] = people as [string, string, string];
  const [again, london] = [mention("person", 12, 15), mention("place", 16, 22)];
  const things = () =>
    [...new Set(thingsIn(session.state.labels, SCHEMA as never).values())].map((t) => t.ids);
  const facts = () =>
    [...session.state.labels.values()].flatMap((l) =>
      l.kind === "relation" && l.class_id !== "same_as" ? [l.class_id] : [],
    );
  return { session, ada, she, her, again, london, things, facts };
}

describe("labels that are the same thing", () => {
  it("are joined at once when they are selected, and with whatever each was the same as", () => {
    const { session, ada, she, her, again, things } = open();
    session.select([ada, she]);
    session.startSame();
    session.select([her, again]);
    session.startSame();
    expect(things()).toEqual([
      [ada, she],
      [her, again],
    ]);
    session.select([again, she]);
    session.startSame();
    expect(things()).toEqual([[ada, she, her, again]]);
    session.undo();
    expect(things()).toHaveLength(2);
  });

  it("are joined one click after the other, and asked again another thing begins", () => {
    const { session, ada, she, her, again, things } = open();
    session.select([]);
    session.startSame();
    for (const id of [ada, she]) session.select([id]);
    session.startSame();
    for (const id of [her, again]) session.select([id]);
    session.stopLink();
    session.select([ada]);
    expect(things()).toEqual([
      [ada, she],
      [her, again],
    ]);
  });

  it("stay one thing when a label in the middle is deleted, or turns out to be something else", () => {
    const { session, ada, she, her, again, things } = open();
    session.join([ada, she, her, again]);
    session.remove([she]);
    expect(things()).toEqual([[ada, her, again]]);
    session.leave(her);
    expect(things()).toEqual([[ada, again]]);
  });

  it("are not joined with a label of a class that the relation does not take", () => {
    const { session, ada, london, things } = open();
    expect(session.join([ada, london])).toBe(false);
    expect(things()).toEqual([]);
  });
});

describe("linking when several relations fit", () => {
  it("makes nothing until somebody says which one it is", () => {
    const { session, ada, london, facts } = open();
    session.select([ada]);
    session.startLink();
    session.select([london]);
    expect(facts()).toEqual([]);
    expect(session.state.asking).toEqual({ source: ada, target: london });
    session.linkAs("died_in", ada, london);
    expect(facts()).toEqual(["died_in"]);
    expect(session.state.asking).toBeNull();
  });

  it("goes on when somebody is taken to the label that is being linked", () => {
    const { session, ada } = open();
    session.select([ada]);
    session.startLink();
    session.select([ada]);
    expect(session.state).toMatchObject({ linkMode: "once", linking: ada });
  });

  it("goes on with the same label as long as shift is held, and keeps one fact once", () => {
    const { session, ada, she, london, facts } = open();
    session.join([ada, she]);
    session.select([]);
    session.startLink();
    session.select([ada]);
    session.select([london], "toggle");
    session.linkAs("born_in", ada, london);
    expect(session.state).toMatchObject({ linkMode: "pairs", linking: ada });
    session.linkAs("born_in", she, london);
    expect(facts()).toEqual(["born_in"]);
  });
});
