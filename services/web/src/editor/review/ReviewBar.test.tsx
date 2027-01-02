import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { type EditorActions, EditorActionsProvider } from "../actions";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { ReviewBar } from "./ReviewBar";
import { Review } from "./review";
import type { Dispute } from "./versions";

const PEOPLE = ["Ann Lee", "Bo Ray", "Cy Fox"];
const turn = (who: number, class_id: string, text: string) => ({
  id: `00000000-0000-0000-0000-00000000000${who}`,
  class_id,
  kind: "segment",
  data: { start_ms: 0, end_ms: 900, text },
  attributes: {},
  source: "human",
  edited: false,
});

const submit = vi.fn(async () => {});
let session: EditorSession;
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => session.close());

/** A review of one turn that Ann gave to another speaker, and in which Bo heard another word. */
function open(readOnly = false, notes: string[] = []) {
  const turns = [turn(1, "s1", "I see it"), turn(2, "s2", "I sea it"), turn(3, "s2", "I see it")];
  for (const [i, note] of notes.entries()) Object.assign(turns[i]!.attributes, { note });
  const id = (i: number) => `a000000${i}-0000-0000-0000-000000000000`;
  const workspace = {
    task: { id: "t", state: "review", round: 1 },
    project: { id: "p", name: "Calls", instructions: "", workflow: {} },
    item: { id: "i", key: "a.mp3", modality: "audio", content: null },
    response_order: [],
    former_parts: [],
    label_schema: {
      classes: ["Agent", "Caller"].map((name, i) => ({
        id: `s${i + 1}`,
        name,
        kinds: ["segment"],
        attributes: [{ id: "note", name: "Note", type: "text" }],
      })),
    },
    work: readOnly
      ? null
      : { id: "r", stage: "review", state: "active", version: 0, active_ms: 0, based_on: id(0) },
    annotations: [turns[0]],
    shown: id(0),
    others: PEOPLE.map((name, i) => ({
      assignment_id: id(i),
      user: { id: name, name, has_account: true },
      stage: "annotate",
      state: "submitted",
      annotations: [turns[i]],
    })),
    comments: [],
  } as unknown as Workspace;
  const task = new MemoryServer().add({ id: "p" } as Schemas["ProjectDetail"], workspace);
  session = new EditorSession(task.workspace());
  const about = { labels: Object.fromEntries(turns.map((t, i) => [id(i), [t.id]])), joins: [] };
  const said = (...voices: [number[], unknown][]) =>
    voices.map(([by, value]) => ({ by: by.map(id), value }));
  session.review = new Review(session, [
    {
      id: "who",
      about: "class",
      class_id: "s2",
      said: said([[1, 2], "s2"], [[0], "s1"]),
      ...about,
    },
    {
      id: "words",
      about: "words",
      class_id: "s2",
      said: said([[0, 2], "I see it"], [[1], "I sea it"]),
      ...about,
    },
    ...(notes.length
      ? [
          {
            id: "note",
            about: "attribute",
            class_id: "s2",
            name: "note",
            said: notes.map((note, i) => ({ by: [id(i)], value: note })),
            ...about,
          },
        ]
      : []),
  ] as unknown as Dispute[]);
  session.review.begin([]);
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <EditorActionsProvider value={{ permissions: [], submit } as unknown as EditorActions}>
          <ReviewBar />
        </EditorActionsProvider>
      </SessionProvider>
    </TooltipProvider>,
  );
}
const press = (key: string, more: object = {}) =>
  act(() => void fireEvent.keyDown(document.body, { key, ...more }));
const words = () => screen.getByRole("status").textContent;
/** What can be chosen, and a star where the labels have it already. */
const choices = () =>
  within(screen.getByRole("group"))
    .getAllByRole("button")
    .filter((b) => b.hasAttribute("aria-pressed"))
    .map((b) => `${b.textContent}${b.getAttribute("aria-pressed") === "true" ? "*" : ""}`);
const label = () => [...session.state.labels.values()][0]!;

it("leads from one difference to the next, and then to the end of the review", async () => {
  open();
  expect(words()).toBe("2 by majority");
  press("Enter");
  expect([words(), choices()]).toEqual(["Class", ["CallerBRCFEnter*", "AgentAL2"]]);
  press("2");
  expect(label().class_id).toBe("s1");
  expect([words(), choices()]).toEqual(["AgentWords", ["I see itALCFEnter*", "I sea itBR2"]]);
  press("Enter");
  expect(words()).toBe("2 settled");
  fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
  expect(submit).toHaveBeenCalledOnce();
});

it("underlines the words that differ in what people wrote, unless most of them do", () => {
  const marks = () => [...document.querySelectorAll("mark")].map((mark) => mark.textContent);
  const walk = () =>
    ["Enter", "Tab", "Tab"].map((key) => {
      press(key);
      return marks();
    });
  open(false, ["Invoice A-2041", "Invoice A-2014"]);
  expect(walk()).toEqual([[], ["see", "sea"], ["2041", "2014"]]);
  cleanup();
  open(false, ["Too loud to hear", "She laughs"]);
  expect(walk().at(-1)).toEqual([]);
});

it("puts the versions above the question as soon as it has too little room beside them", () => {
  const measures: (() => void)[] = [];
  class Observer {
    constructor(measure: () => void) {
      measures.push(measure);
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", Observer);
  open();
  press("Enter");
  const isAbove = () => {
    const [first] = screen.getAllByRole("button", { name: /^Caller/ });
    const place = first!.compareDocumentPosition(screen.getByRole("status"));
    return place === Node.DOCUMENT_POSITION_FOLLOWING;
  };
  expect(isAbove()).toBe(false);
  // The row got narrower, and nothing else changed.
  Object.defineProperty(screen.getByRole("status"), "scrollWidth", { value: 30 });
  act(() => {
    for (const measure of measures) measure();
  });
  expect(isAbove()).toBe(true);
});

it("shows who only looks the same walk, without anything to decide", () => {
  open(true);
  expect(words()).toBe("2 differences");
  press("Enter");
  press("1");
  expect(label().class_id).toBe("s1");
  press("Tab");
  expect(words()).toContain("Words");
  press("Escape");
  expect(words()).toBe("2 differences");
});

it("keeps everything as it is with one key", () => {
  open();
  press("Enter", { shiftKey: true });
  expect(words()).toBe("2 settled");
  expect(label().class_id).toBe("s2");
});
