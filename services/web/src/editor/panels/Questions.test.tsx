import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries, type Schemas } from "@/api/client";
import { useShortcuts } from "@/lib/shortcuts";
import { TooltipProvider } from "@/ui";
import { type EditorActions, EditorActionsProvider } from "../actions";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { ItemQuestions } from "./Questions";

const WORKSPACE = {
  task: { id: "t1", state: "todo", round: 1, batch_name: null, due_at: null },
  project: { id: "p1", name: "Cars", instructions: "", workflow: {} },
  item: { id: "i1", key: "a.jpg", modality: "image", content: null },
  response_order: [],
  former_parts: [],
  label_schema: {
    classes: [{ id: "car", name: "Car", color: "#2563EB", kinds: ["bbox"] }],
    questions: [{ id: "blurry", title: "Blurry?", type: "boolean" }],
  },
  work: { id: "a1", stage: "annotate", state: "active", version: 0, active_ms: 0 },
  annotations: [],
  others: [],
  returned_because: null,
  comments: [],
} as unknown as Workspace;

const Opened = ({ session, children }: { session: EditorSession; children: ReactNode }) => (
  <QueryClientProvider client={queries}>
    <SessionProvider session={session}>{children}</SessionProvider>
  </QueryClientProvider>
);

let session: EditorSession;
beforeEach(() => {
  const server = new MemoryServer();
  const task = server.add({ id: "p1" } as Schemas["ProjectDetail"], WORKSPACE);
  vi.stubGlobal("fetch", server.answer);
  vi.stubGlobal("CSS", { escape: (text: string) => text }); // jsdom has none
  session = new EditorSession(task.workspace());
});
afterEach(async () => {
  await session.close();
  vi.unstubAllGlobals();
});

it("types the letters of an answer, also when tools with the same keys appear later", async () => {
  const names = ["Overpass", "Intersection", "River", "Forest", "Freeway", "Harbor", "Beach"];
  const options = [...names, ...names.map((n) => `${n} 2`)].map((name) => ({ id: name, name }));
  const { workspace } = session.state;
  const question = { id: "scene", title: "What is it?", type: "select", options };
  session.store.setState({
    workspace: { ...workspace, label_schema: { questions: [question] } } as unknown as Workspace,
  });
  const hide = vi.fn();
  const Tools = () => {
    useShortcuts([{ keys: "o", run: hide }]);
    return null;
  };
  const page = (hasTools: boolean) => (
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
        {hasTools && <Tools />}
      </Opened>
    </TooltipProvider>
  );
  const { rerender, getByRole } = render(page(false));
  rerender(page(true));
  act(() => void fireEvent.keyDown(document.body, { key: "o", code: "KeyO" }));
  expect(hide).not.toHaveBeenCalled();
  expect((getByRole("combobox") as HTMLInputElement).value).toBe("o");
});

it("has the minus of a scale and the arrows before tools that appear later", () => {
  const questions = [
    { id: "better", title: "Which is better?", type: "rating", min: -3, max: 3 },
    { id: "clear", title: "Is it clear?", type: "boolean" },
  ];
  session.state.workspace.label_schema = { questions } as never;
  const zoom = vi.fn();
  const Tools = () => {
    useShortcuts([{ keys: ["-", "arrowup"], run: zoom }]);
    return null;
  };
  const page = (hasTools: boolean) => (
    <Opened session={session}>
      <ItemQuestions />
      {hasTools && <Tools />}
    </Opened>
  );
  const { rerender } = render(page(false));
  rerender(page(true));
  const press = (key: string) => act(() => void fireEvent.keyDown(document.body, { key }));
  const answers = () => [...session.state.labels.values()].map((l) => [l.class_id, l.data]);

  press("-");
  expect(answers()).toEqual([["better", { value: -3 }]]);
  press("-"); // means nothing to the next question
  expect(zoom).toHaveBeenCalledTimes(1);
  press("ArrowUp");
  press("2");
  expect(answers()).toEqual([["better", { value: 2 }]]);
  expect(zoom).toHaveBeenCalledTimes(1);
});

it("chooses what people said with a digit, in a list that is too long for digits", () => {
  const options = Array.from({ length: 28 }, (_, i) => ({ id: `o${i}`, name: `Feeling ${i}` }));
  const { workspace } = session.state;
  workspace.label_schema = {
    questions: [{ id: "q", title: "Which feeling?", type: "select", options }],
  } as never;
  workspace.others = ["o9", "o9", "o4"].map((value, i) => ({
    assignment_id: `${i}`,
    user: { id: `${i}`, name: `Person ${i}` },
    stage: "annotate",
    annotations: [{ id: `${i}`, kind: "answer", class_id: "q", data: { value } }],
  })) as never;
  (session as { stage: string }).stage = "review";
  render(
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  act(() => void fireEvent.keyDown(document.body, { key: "2", code: "Digit2" }));
  expect([...session.state.labels.values()].map((l) => l.data)).toEqual([{ value: "o4" }]);
});

it.each(["before", "after"])(
  "takes Esc only while it has the keys, mounted %s the tools",
  (when) => {
    const cancel = vi.fn();
    const Tools = () => {
      useShortcuts([{ keys: "escape", run: cancel }]);
      return null;
    };
    render(
      <Opened session={session}>
        {when === "after" && <Tools />}
        <ItemQuestions />
        {when === "before" && <Tools />}
      </Opened>,
    );
    const press = (key: string, code = key) =>
      act(() => fireEvent.keyDown(document.body, { key, code }));

    press("Escape");
    expect(cancel).toHaveBeenCalledTimes(1);
    press("q", "KeyQ");
    press("Escape");
    expect(cancel).toHaveBeenCalledTimes(1);
    press("1", "Digit1");
    expect(session.state.labels.size).toBe(0);
    press("q", "KeyQ");
    press("1", "Digit1");
    expect(session.state.labels.size).toBe(1);
  },
);

it("finds one of many answers by its name or meaning, and keeps those that stand alone apart", () => {
  vi.stubGlobal("localStorage", { getItem: () => null });
  const names =
    "joy anger love fear grief pride relief desire caring remorse disgust sadness neutral";
  const options = names.split(" ").map((id) => ({
    id,
    name: id,
    description: id === "anger" ? "Displeasure" : "",
    alone: id === "neutral",
  }));
  const { workspace } = session.state;
  workspace.label_schema = {
    questions: [{ id: "q", title: "Which emotions?", type: "multiselect", options }],
  } as never;
  const page = render(
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  const find = (letters: string) => {
    act(() => fireEvent.keyDown(document.body, { key: letters[0], code: "" }));
    const field = page.getByRole("combobox");
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: letters } });
    fireEvent.keyDown(field, { key: "Enter" });
  };
  const answer = () => [...session.state.labels.values()][0]?.data;

  find("lo");
  find("displ"); // what anger means
  expect(answer()).toMatchObject({ value: ["anger", "love"] });
  find("neu");
  expect(answer()).toMatchObject({ value: ["neutral"] });
  find("joy");
  expect(answer()).toMatchObject({ value: ["joy"] });
  page.getByRole("button", { name: "Take joy away" });
});

it("says who suggested an answer and why, once, and asks nobody to check what people brought in", () => {
  const { workspace } = session.state;
  const questions = ["Topic", "Tone", "Age"].map((title) => ({
    id: title,
    title,
    type: "boolean",
  }));
  const answer = (class_id: string, source: string, note: string) => ({
    ...{ id: class_id, class_id, kind: "answer", data: { value: true, note }, source },
    ...{ attributes: {}, confidence: null, edited: false },
  });
  const annotations = [
    answer("Tone", "model", "It asks for money"),
    answer("Topic", "model", "It asks for money"),
    answer("Age", "import", "He says so"),
  ];
  const now = { ...workspace, suggested_by: "my-agent", annotations, label_schema: { questions } };
  session = new EditorSession(now as unknown as Workspace);
  const { getAllByText, getAllByLabelText, getByText } = render(
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  const [reason, ...more] = getAllByText("It asks for money");
  expect(reason!.closest("fieldset")!.textContent).toMatch(/^Topic/);
  expect(more).toEqual([]);
  expect(getByText("He says so")).toBeTruthy();
  const marks = getAllByLabelText("Suggested").map((icon) => icon.parentElement!.title);
  expect(marks).toEqual(Array(2).fill("Suggested by my-agent. Choose it when it is right"));
});

it("says with Enter that a suggested answer is right, and goes to the next suggestion", () => {
  const { workspace } = session.state;
  const names = ["Blurry?", "Dark?", "Wet?", "Old?"];
  const schema = { questions: names.map((title) => ({ id: title, title, type: "boolean" })) };
  const answers = names.map((id) => ({
    ...{ id, kind: "answer", class_id: id, data: { value: true }, attributes: {}, edited: false },
    source: id === "Dark?" ? "human" : "model",
  }));
  session.store.setState({
    workspace: { ...workspace, label_schema: schema } as unknown as Workspace,
    labels: new Map(answers.map((a) => [a.id, a])) as never,
  });
  const page = render(
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  const enter = (at: Element = document.body) =>
    fireEvent.keyDown(at, { key: "Enter", code: "Enter" });
  const right = () => [...session.state.labels.values()].filter((l) => l.edited).map((l) => l.id);

  enter();
  expect(right()).toEqual(["Blurry?"]);
  const wet = page.getByRole("group", { name: /Wet/ });
  const no = [...wet.querySelectorAll("button")].find((b) => b.textContent?.includes("No"))!;
  act(() => fireEvent.click(no));
  // The click leaves the focus there, and Enter must not take that answer away.
  expect(enter(no)).toBe(false);
  expect(right()).toEqual(["Blurry?", "Wet?", "Old?"]);
  expect(session.state.labels.get("Wet?")?.data).toMatchObject({ value: false });
  expect(enter(no), "a button is pressed when nothing is left to confirm").toBe(true);
});

it("goes on after a click on a suggested answer, but not after one that takes an answer away", () => {
  const { workspace } = session.state;
  const names = ["Blurry?", "Dark?"];
  const schema = { questions: names.map((title) => ({ id: title, title, type: "boolean" })) };
  const one = {
    ...{ id: "a", kind: "answer", class_id: "Blurry?" },
    attributes: {},
    edited: false,
  };
  session.store.setState({
    workspace: { ...workspace, label_schema: schema } as unknown as Workspace,
    labels: new Map([["a", { ...one, source: "model", data: { value: true } }]]) as never,
  });
  const page = render(
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  const yes = within(page.getByRole("group", { name: /Blurry/ })).getByText("Yes");
  const saidTo = (question: string) =>
    [...session.state.labels.values()].find((l) => l.class_id === question)?.data;
  act(() => fireEvent.click(yes));
  expect(session.state.labels.get("a")?.edited).toBe(true);
  fireEvent.keyDown(document.body, { key: "2", code: "Digit2" });
  expect(saidTo("Dark?")).toMatchObject({ value: false });
  act(() => fireEvent.click(yes));
  fireEvent.keyDown(document.body, { key: "2", code: "Digit2" });
  expect(saidTo("Blurry?")).toMatchObject({ value: false });
  act(() => session.undo());
  fireEvent.keyDown(document.body, { key: "1", code: "Digit1" });
  expect(saidTo("Blurry?"), "after an undo, the keys answer the same question").toMatchObject({
    value: true,
  });
  expect(saidTo("Dark?")).toMatchObject({ value: false });
});

it("finishes the item with Enter when its only question has a suggested answer", () => {
  const { workspace } = session.state;
  const one = { ...{ id: "a", kind: "answer", class_id: "dark" }, attributes: {}, edited: false };
  session.store.setState({
    workspace: {
      ...workspace,
      work: { ...workspace.work, stage: "annotate" },
      label_schema: { questions: [{ id: "dark", title: "Dark?", type: "boolean" }] },
    } as unknown as Workspace,
    labels: new Map([["a", { ...one, source: "model", data: { value: true } }]]) as never,
  });
  const submit = vi.fn(async () => undefined);
  render(
    <TooltipProvider>
      <EditorActionsProvider value={{ permissions: [], submit } as unknown as EditorActions}>
        <Opened session={session}>
          <ItemQuestions />
        </Opened>
      </EditorActionsProvider>
    </TooltipProvider>,
  );
  fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" });
  expect(session.state.labels.get("a")?.edited).toBe(true);
  expect(submit).toHaveBeenCalledOnce();
  fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" });
  expect(submit).toHaveBeenCalledOnce();
});

it("shows who said what, and nobody's answer as that of the task, until it is decided", () => {
  const says = (id: string, value: boolean) => ({
    assignment_id: id,
    user: { id, name: id, has_account: true },
    stage: "annotate",
    state: "submitted",
    annotations: [{ id: `${id}'s`, kind: "answer", class_id: "blurry", data: { value } }],
  });
  const others = [says("Ann", true), says("Bob", false), says("Cem", false)];
  const looking = new EditorSession({
    ...WORKSPACE,
    work: null,
    others,
    shown: "Bob",
    annotations: others[1]!.annotations,
  } as unknown as Workspace);
  const page = render(
    <TooltipProvider>
      <Opened session={looking}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  page.getByText("Nobody has decided yet");
  const buttons = page.getAllByRole("button", { name: /Yes|No/ });
  expect(buttons.map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
    ["Yes1", "false"],
    ["No2", "false"],
  ]);
});

/** Opens a task that asks these questions, beside classes or alone. */
function ask(questions: object[], more: object = {}) {
  vi.stubGlobal("localStorage", { getItem: () => null });
  const { workspace } = session.state;
  const label_schema = { questions, ...more } as unknown as Workspace["label_schema"];
  session.store.setState({ workspace: { ...workspace, label_schema } });
  const page = render(
    <TooltipProvider>
      <Opened session={session}>
        <ItemQuestions />
      </Opened>
    </TooltipProvider>,
  );
  const said = () =>
    Object.fromEntries(
      [...session.state.labels.values()].map((l) => [
        l.class_id,
        (l.data as { value: unknown }).value,
      ]),
    );
  const press = (key: string, more: object = {}) =>
    act(() => void fireEvent.keyDown(document.activeElement ?? document.body, { key, ...more }));
  const button = (question: string, name: string) =>
    [...page.getByRole("group", { name: question }).querySelectorAll("button")].find((b) =>
      b.textContent?.endsWith(name),
    )!;
  return { page, said, press, button };
}
const option = (id: string, more: object = {}) => ({ id, name: id, ...more });
const sayYes = (id: string) => ({ id, title: id, type: "boolean" });

it("changes nothing while the mouse is pressed on an answer of another question", () => {
  const { page, said, button } = ask([
    sayYes("sharp"),
    { id: "kind", title: "kind", type: "select", options: [option("cut"), option("fade")] },
    { id: "parts", title: "parts", type: "multiselect", options: [option("text"), option("logo")] },
    { id: "grade", title: "grade", type: "rating", min: 1, max: 10 },
  ]);
  const looks = () => page.container.innerHTML;
  for (const [question, name] of [
    ["kind", "fade"],
    ["parts", "logo"],
    ["grade", "10"],
    ["sharp", "No"],
  ] as const) {
    const before = looks();
    const places = page.container.textContent;
    fireEvent.pointerDown(button(question, name));
    act(() => button(question, name).focus());
    expect(looks(), question).toBe(before);
    fireEvent.pointerUp(button(question, name));
    fireEvent.click(button(question, name));
    expect(page.container.textContent, "a place for every digit is always there").toBe(places);
  }
  expect(said()).toEqual({ kind: "fade", parts: ["logo"], grade: 10, sharp: false });
});

it("goes on to the question that an answer has opened, also after one that stands alone", () => {
  const { said, press } = ask(
    [
      { id: "wrong", title: "wrong", type: "multiselect" } as object,
      sayYes("shot"),
      { ...sayYes("still"), show_if: { field: "shot", any_of: [true] } },
      sayYes("fast"),
    ].map((q, i) =>
      i ? q : { ...q, options: [option("blurry"), option("nothing", { alone: true })] },
    ),
  );
  press("2");
  press("1");
  press("2");
  expect(said()).toEqual({ wrong: ["nothing"], shot: true, still: false });
});

it("leaves the digits to the classes after a click on an answer", () => {
  const classes = [{ id: "car", name: "Car", color: "#2563EB", kinds: ["bbox"] }];
  const { said, press, button } = ask([sayYes("wet"), sayYes("dark")], { classes });
  fireEvent.pointerDown(button("wet", "Yes"));
  fireEvent.click(button("wet", "Yes"));
  press("1");
  expect(said()).toEqual({ wet: true });
  press("q");
  press("1");
  expect(said()).toEqual({ wet: true, dark: true });
});

it("writes answers and goes from one to the next without the mouse", () => {
  const { page, press } = ask([
    { id: "text", title: "text", type: "text" },
    sayYes("loud"),
    { id: "note", title: "note", type: "text" },
  ]);
  const field = (name: string) => page.getByRole("textbox", { name });
  expect(document.activeElement, "a task that begins with words").toBe(field("text"));
  press("ArrowDown", { altKey: true });
  expect(document.activeElement).toBe(document.body);
  press("1");
  expect(document.activeElement).toBe(document.body);
  press("Enter");
  expect(document.activeElement).toBe(field("note"));
});

it("takes the last answer away with Backspace in the empty field", () => {
  const options = [..."abcdefghijklmn"].map((id) => option(id));
  const { page, said, press } = ask([{ id: "q", title: "q", type: "multiselect", options }]);
  act(() => session.answer("q", ["b", "d"]));
  act(() => page.getByRole("combobox").focus());
  press("Backspace");
  expect(said()).toEqual({ q: ["b"] });
});
