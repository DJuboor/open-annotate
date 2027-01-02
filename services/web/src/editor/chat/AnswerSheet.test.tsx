import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { useShortcuts } from "@/lib/shortcuts";
import { TooltipProvider } from "@/ui";
import { type EditorActions, EditorActionsProvider } from "../actions";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { missing } from "../required";
import { Review } from "../review/review";
import type { Dispute } from "../review/versions";
import { EditorSession } from "../session";
import type { Question, Workspace } from "../types";
import { AnswerSheet, KeepHere, useBlocks } from "./AnswerSheet";
import { comparedIn, partsOf, readContent } from "./content";
import { ChatProvider } from "./context";
import { Flow } from "./flow";
import { inside, Keys } from "./keys";

vi.mock("@/api/client", async (original) => ({
  ...(await original<typeof import("@/api/client")>()),
  api: { useQuery: () => ({ data: undefined }) },
}));
vi.mock("@/shell/project", () => ({ useProjectQuery: () => ({ data: undefined }) }));
vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  // What jsdom does not have.
  vi.stubGlobal("CSS", { escape: (text: string) => text });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});

let session: EditorSession;
afterEach(() => session.close());

const Sheet = () => (
  <>
    <AnswerSheet blocks={useBlocks()} />
    <KeepHere />
  </>
);

/** What is asked about two responses. */
function open(
  questions: Partial<Question>[],
  annotations: object[] = [],
  others: object[] = [],
  rubric: object[] = [],
): Flow {
  const item = { responses: [{ id: "x" }, { id: "y" }], rubric };
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Answers", instructions: "", workflow: {} },
      item: { id: "i", key: "one", modality: "chat", content: item, metadata: {} },
      response_order: ["x", "y"],
      former_parts: [],
      label_schema: { questions },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations,
      others,
      comments: [],
    } as unknown as Workspace,
  );
  session = new EditorSession(task.workspace());
  const asked = questions as Question[];
  const content = readContent(item);
  const order = content.responses;
  const parts = partsOf(content, order, asked);
  const flow = new Flow(session, parts, parts, comparedIn(content, order));
  flow.ticks = rubric.length > 0;
  const chat = { flow, content, order, questions: asked, names: [] };
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <ChatProvider value={{ ...chat, formatted: false, marking: false }}>
          <Keys />
          <div data-chat>
            <EditorActionsProvider
              value={{ permissions: [] as EditorActions["permissions"] } as EditorActions}
            >
              <Sheet />
            </EditorActionsProvider>
          </div>
        </ChatProvider>
      </SessionProvider>
    </TooltipProvider>,
  );
  return flow;
}
const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });

/** Given a comparison in focus, its group has the name of the question, and each step its digit. */
it("shows the digits of a comparison", () => {
  open([{ id: "better", title: "Which is better?", type: "preference", required: true }]);
  const steps = within(screen.getByRole("group", { name: "Which is better?" })).getAllByRole(
    "button",
  );
  expect(steps.map((s) => s.textContent![0])).toEqual([..."1234567"]);
});

/** Given questions about each response and about both, all of them can be answered at once. */
it("folds nothing, and has a column for each response", () => {
  const flow = open([
    { id: "better", title: "Which is better?", type: "preference", required: true },
    { id: "send", title: "Send it?", type: "boolean", scope: "response", required: true },
    {
      id: "wrong",
      title: "What is wrong?",
      type: "multiselect",
      scope: "response",
      options: [OPTION],
    },
    { id: "more", title: "Anything else?", type: "text" },
  ]);
  expect(document.querySelector("[aria-expanded]")).toBeNull();
  const click = (group: string, button: string) =>
    fireEvent.click(
      within(screen.getByRole("group", { name: group })).getByRole("button", { name: button }),
      { detail: 1 },
    );
  click("Send it? B", "No");
  click("What is wrong? A", "Following the instructions, A");
  fireEvent.change(screen.getByRole("textbox", { name: "Anything else?" }), {
    target: { value: "No" },
  });
  const said = Object.fromEntries([...flow.answers].map(([key, { value }]) => [key, value]));
  expect(said).toEqual({
    "send@responses/y": false,
    "wrong@responses/x": ["instructions"],
    more: "No",
  });
});

/** Given an answer that somebody clicked, Enter goes on and does not click it again. */
it("goes on with Enter after a click", () => {
  const flow = open([
    { id: "right", title: "Right?", type: "boolean", required: true },
    { id: "tone", title: "Tone?", type: "rating", min: 1, max: 5 },
    { id: "length", title: "Length?", type: "rating", min: 1, max: 5 },
  ]);
  const yes = within(screen.getByRole("group", { name: "Right?" })).getByText("Yes");
  yes.closest("button")!.focus();
  fireEvent.click(yes, { detail: 1 });
  press("Enter");
  expect(flow.answers.get("right")?.value).toBe(true);
  expect(flow.asked?.key).toBe("tone");
});

/** Given an answer that a model suggested, a click on it says that it is right, and goes on. */
it("goes on after a click on a suggested answer", () => {
  const said = { id: "l", class_id: "right", kind: "answer", source: "model" };
  const flow = open(
    [
      { id: "right", title: "Right?", type: "boolean", required: true },
      { id: "cause", title: "What decided it?", type: "select", required: true, options: [OPTION] },
    ],
    [{ ...said, data: { value: true } }],
  );
  const right = within(screen.getByRole("group", { name: "Right?" }));
  fireEvent.click(right.getByText("Yes"), { detail: 1 });
  expect(session.state.labels.get("l")).toMatchObject({ edited: true, data: { value: true } });
  expect(flow.asked?.key).toBe("cause");
});

/** Given suggestions for two questions, one button that stays in its place keeps them in turn. */
it("keeps one suggestion after the other with the same button", () => {
  const said = { kind: "answer", source: "model" };
  const flow = open(
    [
      { id: "right", title: "Right?", type: "boolean", required: true },
      { id: "clear", title: "Clear?", type: "boolean", required: true },
    ],
    [
      { ...said, id: "l", class_id: "right", data: { value: true } },
      { ...said, id: "m", class_id: "clear", data: { value: false } },
    ],
  );
  fireEvent.click(screen.getByRole("button", { name: /^Keep/ }));
  expect(flow.asked?.key).toBe("clear");
  fireEvent.click(screen.getByRole("button", { name: /^Keep/ }));
  expect(["l", "m"].map((id) => session.state.labels.get(id)?.edited)).toEqual([true, true]);
  expect(screen.queryByRole("button", { name: /^Keep/ })).toBeNull();
});

/** Given two answers, undo goes back to the question of each, and the next key answers it. */
it("goes to the question whose answer was taken back", () => {
  const flow = open([
    { id: "right", title: "Right?", type: "boolean", required: true },
    { id: "tone", title: "Tone?", type: "boolean", required: true },
    { id: "why", title: "Why?", type: "text", required: true },
  ]);
  press("1");
  press("1");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Why?" }));
  act(() => session.undo());
  expect([flow.asked?.key, flow.answers.has("tone")]).toEqual(["tone", false]);
  act(() => session.undo());
  press("2");
  expect(flow.answers.get("right")?.value).toBe(false);
  expect(flow.answers.has("tone")).toBe(false);
});

/** Given another answer than before, typing replaces the old reason. */
it("selects the old reason when the answer changes", () => {
  const flow = open([
    { id: "better", title: "Which is better?", type: "preference", explain: true, required: true },
  ]);
  press("1");
  session.explain("better", "A is correct");
  act(() => (document.activeElement as HTMLElement).blur());
  press("7");
  const field = screen.getByLabelText<HTMLTextAreaElement>("Reason for Which is better?");
  expect(document.activeElement).toBe(field);
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, "A is correct".length]);
  expect(flow.answers.get("better")).toMatchObject({ value: 3, note: "A is correct" });
});

const OPTION = { id: "instructions", name: "Following the instructions" };

/**
 * Given three people who do not agree, the question is marked, their reasons stand below it, and
 * the answer of one of them shows when a reviewer asks for that person.
 */
it("marks for a reviewer where people differ, and says why they chose it", () => {
  const said = (id: string, name: string, value: boolean, note: string) => {
    const data = { value, note, target: "responses/x" };
    const annotations = [{ id: `${id}-send`, class_id: "send", kind: "answer", data }];
    return {
      assignment_id: id,
      stage: "annotate",
      state: "submitted",
      user: { name },
      annotations,
    };
  };
  open(
    [{ id: "send", title: "Send it?", type: "boolean", scope: "response", explain: true }],
    [],
    [
      said("1", "Ada Lind", true, "Short"),
      said("2", "Bo Ruiz", false, "Wrong"),
      said("3", "Cy Ek", true, "Short"),
    ],
  );
  const voices = [
    { by: ["1", "3"], value: true },
    { by: ["2"], value: false },
  ];
  const about = { about: "answer", class_id: "send", target: "responses/x" };
  const dispute = { id: "d", said: voices, labels: {}, joins: [], ...about };
  act(() => {
    session.review = new Review(session, [dispute as unknown as Dispute]);
    session.answer("send", true, "responses/x");
  });
  const answers = () =>
    within(screen.getByRole("group", { name: "Send it? A" }))
      .getAllByRole("button")
      .map((b) => b.textContent);
  expect(answers()).toEqual(["Yes", "No"]);
  expect(screen.getByText("Settled")).toBeTruthy();
  const reasons = () => screen.getAllByRole("listitem").map((r) => r.textContent);
  expect(reasons()).toEqual(["ALCE“Short”", "BR“Wrong”"]);

  act(() => session.compare("2"));
  expect(answers()).toEqual(["Yes", "NoBR"]);
  expect(reasons()).toEqual(["BR“Wrong”"]);
});

/** Given a question that was scrolled away, its key brings it back before it answers. */
it("answers nothing that is not on the screen", () => {
  const flow = open([{ id: "right", title: "Right?", type: "boolean", required: true }]);
  const box = { top: -300, bottom: -250, height: 50 } as DOMRect;
  const group = screen.getByRole("group", { name: "Right?" });
  vi.spyOn(group, "getBoundingClientRect").mockReturnValue(box);
  press("1");
  expect(flow.answers.size).toBe(0);
  vi.mocked(group.getBoundingClientRect).mockReturnValue({ ...box, top: 100, bottom: 150 });
  press("1");
  expect(flow.answers.get("right")?.value).toBe(true);
});

/** Given a sentence as an answer, Enter goes on, and makes a line only in an answer to train on. */
it("goes on with Enter from a written answer", () => {
  const flow = open([
    { id: "instead", title: "What instead?", type: "text", required: true },
    { id: "right", title: "Right?", type: "boolean", required: true },
    { id: "better", title: "A better answer?", type: "text", rewrites: true, required: true },
  ]);
  const write = (title: string) => {
    const field = screen.getByRole("textbox", { name: title });
    act(() => field.focus());
    fireEvent.change(field, { target: { value: "Look it up" } });
    return fireEvent.keyDown(field, { key: "Enter" });
  };
  act(() => flow.goToQuestion("instead"));
  write("What instead?");
  expect(flow.asked?.key).toBe("right");
  act(() => flow.goToQuestion("better"));
  expect(write("A better answer?"), "the browser makes the line").toBe(true);
  expect(flow.asked?.key).toBe("better");
});

/** Given a task that just opened, the focus is on the work around the chat, and Tab works there. */
it("takes Tab where the focus is when a task opens", () => {
  open([{ id: "right", title: "Right?", type: "boolean", required: true }]);
  const chat = document.querySelector("[data-chat]")!;
  const other = document.body.appendChild(document.createElement("button"));
  const at = (target: Element) => inside({ target });
  expect([chat, chat.parentElement!, document.body, other].map(at)).toEqual([
    true,
    true,
    true,
    false,
  ]);
  other.remove();
});

/** Given the reason that a reviewer took over, it stands in the field and not once more below. */
it("does not repeat the reason that is in the field", () => {
  const answer = { id: "a", class_id: "send", kind: "answer", source: "human" };
  const data = { value: true, note: "Short", target: "responses/x" };
  const said = { assignment_id: "1", stage: "annotate", state: "submitted", user: { name: "Ada" } };
  open(
    [{ id: "send", title: "Send it?", type: "boolean", scope: "response", explain: true }],
    [{ ...answer, data }],
    [
      { ...said, annotations: [{ ...answer, data }] },
      { ...said, annotations: [{ ...answer, data: { ...data, note: "Clear" } }] },
    ],
  );
  expect(screen.getAllByRole("listitem").map((r) => r.textContent)).toEqual(["A“Clear”"]);
});

/** Given words that a model wrote, Enter says that they are right and adds nothing to them. */
it("goes past a suggested text with Enter", () => {
  const written = { id: "l", class_id: "fix", kind: "answer", source: "model" };
  const flow = open(
    [
      { id: "fix", title: "What should it say?", type: "text" },
      { id: "right", title: "Right?", type: "boolean", required: true },
    ],
    [{ ...written, data: { value: "Nine" } }],
  );
  act(() => flow.goToQuestion("fix"));
  press("Enter");
  expect(session.state.labels.get("l")).toMatchObject({ edited: true, data: { value: "Nine" } });
  expect(flow.asked?.key).toBe("right");
});

/** Given two criteria of the item, people press the letters of the responses that meet them. */
it("has a mark for each response at every criterion of the item", () => {
  const met = { id: "met", title: "Met?", type: "boolean", scope: "criterion", required: true };
  const criteria = [
    { id: "1", criterion: "Names the dose", points: 5, tags: [] },
    { id: "2", criterion: "Is rude", points: -3, tags: [] },
  ];
  const flow = open([met as Question], [], [], criteria);
  const marks = () =>
    screen.getAllByRole("button", { name: /^Response [AB]$/, pressed: undefined }).slice(2);
  const pressed = () => marks().map((m) => m.getAttribute("aria-pressed"));
  expect(screen.getByRole("heading", { name: "Met?" })).toBeTruthy();
  expect(screen.getAllByText("Mistake")).toHaveLength(1);
  expect(pressed()).toEqual(["mixed", "mixed", "mixed", "mixed"]);
  press("b");
  press("Enter");
  expect(pressed()).toEqual(["false", "true", "mixed", "mixed"]);
  fireEvent.click(screen.getByRole("button", { name: /^None/ }), { detail: 1 });
  expect(pressed()).toEqual(["false", "true", "false", "false"]);
  expect([...flow.answers.keys()]).toHaveLength(4);
  act(() => session.undo());
  expect(pressed(), "a row is one step").toEqual(["false", "true", "mixed", "mixed"]);
});

/** Given marks that are left, Shift and Enter is for them, and then for what else wants it. */
it("says no to the marks that are left before others get the same keys", () => {
  const met = { id: "met", title: "Met?", type: "boolean", scope: "criterion", required: true };
  const criteria = ["1", "2"].map((id) => ({ id, criterion: id, points: 1, tags: [] }));
  const flow = open([met as Question], [], [], criteria);
  const other = vi.fn();
  const Other = () => {
    useShortcuts([{ keys: "shift+enter", run: other }]);
    return null;
  };
  const both = () => fireEvent.keyDown(document.body, { key: "Enter", shiftKey: true });
  press("b");
  render(<Other />);
  both();
  const said = [...flow.answers.values()].map((a) => a.value);
  expect(said).toEqual([true, false, false, false]);
  expect(other).not.toHaveBeenCalled();
  both();
  expect(other).toHaveBeenCalledOnce();
});

const RUBRIC = { id: "rubric", title: "The rubric", type: "rubric", required: true } as Question;
const criteriaOf = () =>
  (session.answerTo("rubric")?.data.value as { criterion: string; points: number }[]).map(
    (c) => `${c.points} ${c.criterion}`,
  );

/** Given an empty rubric, its criteria are written, weighed, moved and removed with keys alone. */
it("writes a rubric with the keyboard", () => {
  open([RUBRIC]);
  const write = (words: string) => {
    press("c");
    fireEvent.change(document.activeElement!, { target: { value: words } });
    press("Escape");
  };
  write("Names the dose");
  press("7");
  write("Is rude");
  press("-");
  press("3");
  expect(criteriaOf()).toEqual(["7 Names the dose", "-3 Is rude"]);
  fireEvent.keyDown(document.body, { key: "ArrowUp", altKey: true });
  expect(criteriaOf()).toEqual(["-3 Is rude", "7 Names the dose"]);
  press("Backspace");
  expect(criteriaOf()).toEqual(["7 Names the dose"]);
});

/** Given a draft of a model, it is finished when each criterion was taken or removed. */
it("takes the criteria that a model suggested one by one", () => {
  const value = ["One", "Two", "Three"].map((criterion) => ({
    id: criterion,
    criterion,
    points: 1,
    tags: [],
  }));
  const draft = { id: "l", class_id: "rubric", kind: "answer", source: "model", data: { value } };
  open([RUBRIC], [draft]);
  const left = () => missing({ questions: [RUBRIC] }, {}, session.state.labels);
  expect(left()).toHaveLength(1);
  press("Enter");
  press("Backspace");
  expect(criteriaOf()).toEqual(["1 One", "1 Three"]);
  expect(left()).toHaveLength(1);
  press("Enter");
  expect(left()).toEqual([]);
});
