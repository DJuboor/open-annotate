import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Question, Workspace } from "../types";
import { Asks } from "./Asks";
import { comparedIn, partsOf, readContent } from "./content";
import { ChatProvider } from "./context";
import { Flow } from "./flow";
import { Keys } from "./keys";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("CSS", { escape: (text: string) => text }); // jsdom has none
});

let session: EditorSession;
afterEach(() => session.close());

/** The questions about two responses as a whole, below texts that need the room. */
function open(
  questions: Partial<Question>[],
  annotations: object[] = [],
  columns: ReactNode = null,
  together = false,
): Flow {
  const item = { responses: [{ id: "x" }, { id: "y" }] };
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
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  session = new EditorSession(task.workspace());
  const asked = questions as Question[];
  const content = readContent(item);
  const order = content.responses;
  const parts = partsOf(content, order, asked);
  const flow = new Flow(session, parts, parts.slice(-1), comparedIn(content, order));
  const chat = { flow, content, order, questions: asked, lead: null, names: [] };
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <ChatProvider value={{ ...chat, formatted: false, marking: false }}>
          <Keys differing={new Set()} together={together} />
          {columns}
          <div data-chat>
            <Asks part={parts.at(-1)!} folds />
          </div>
        </ChatProvider>
      </SessionProvider>
    </TooltipProvider>,
  );
  return flow;
}
const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });

/** Given a comparison in focus, its group has the name of the question, and each step its digit. */
it("shows the digits of a comparison, and says that it wants a reason", () => {
  open([
    { id: "better", title: "Which is better?", type: "preference", explain: true, required: true },
  ]);
  const group = within(screen.getByRole("group", { name: "Which is better?" }));
  const steps = group.getAllByRole("button");
  expect(steps.map((s) => s.textContent![0])).toEqual([..."1234567"]);
  expect(group.getByText("(with a reason)")).toBeDefined();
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
  expect(flow.asked?.key).toBe("length");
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

/** Given two answers, undo goes back to the question of each, and the next key answers it. */
it("goes to the question whose answer was taken back", () => {
  const flow = open([
    { id: "right", title: "Right?", type: "boolean", required: true },
    { id: "tone", title: "Tone?", type: "boolean", required: true },
    { id: "why", title: "Why?", type: "text" },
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

/** Given several questions, the others are a line with their answer, and a field opens on a click. */
it("keeps one question open and the others on a line", () => {
  open([
    { id: "cause", title: "What decided it?", type: "select", required: true, options: [OPTION] },
    { id: "more", title: "Anything else?", type: "text" },
  ]);
  expect(screen.queryByRole("textbox")).toBeNull();
  press("1");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Anything else?" }));
  const line = screen.getByRole("button", { name: /What decided it/ });
  expect(line.textContent).toContain("Following the instructions");
  fireEvent.click(line);
  expect(screen.getByRole("group", { name: "What decided it?" })).toBeDefined();
  expect(screen.queryByRole("textbox")).toBeNull();
});
const OPTION = { id: "instructions", name: "Following the instructions" };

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

/** Given a button below the open question, nothing moves before the click on it has ended. */
it("opens another question only when the click is over", () => {
  const flow = open([
    { id: "cause", title: "What decided it?", type: "select", required: true, options: [OPTION] },
    { id: "bad", title: "Is neither usable?", type: "boolean" },
  ]);
  const no = within(screen.getByRole("group", { name: "Is neither usable?" })).getByText("No");
  fireEvent.pointerDown(no);
  expect(flow.asked?.key).toBe("cause");
  fireEvent.click(no, { detail: 1 });
  expect(flow.answers.get("bad")?.value).toBe(false);
  expect(flow.asked?.key).toBe("cause"); // it is still open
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

/**
 * Given responses that scroll together, Space reads on in the longer one, whichever is in focus.
 * Without that it reads the first one to its end and goes on in the second.
 */
it.each([
  ["together", ["y", "y"]],
  ["one after the other", ["x", "y"]],
])("reads to the end of the longer response, %s", (how, expected) => {
  const scrolled: string[] = [];
  const column = (id: string, scrollHeight: number) => (
    <section key={id} data-part={`responses/${id}`}>
      <div
        data-scroll
        ref={(pane) => {
          if (!pane) return;
          Object.defineProperty(pane, "scrollHeight", { value: scrollHeight });
          pane.scrollBy = () => {
            scrolled.push(id);
            pane.scrollTop = scrollHeight;
          };
        }}
      />
    </section>
  );
  const flow = open(
    [{ id: "better", title: "Which is better?", type: "preference" }],
    [],
    <div data-panes>{[column("x", 300), column("y", 900)]}</div>,
    how === "together",
  );
  act(() => flow.read("responses/x"));
  press(" ");
  press(" ");
  expect(scrolled).toEqual(expected);
});
