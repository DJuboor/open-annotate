import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries, type Schemas } from "@/api/client";
import { ToastHost, TooltipProvider } from "@/ui";
import { SessionProvider } from "./context";
import { type EditorActions, EditorActionsProvider, EditorFrame } from "./Frame";
import { MemoryServer } from "./memory";
import { say } from "./say";
import { EditorSession } from "./session";
import type { Workspace } from "./types";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));
const screenOf = vi.hoisted(() => ({ isPhone: false }));
vi.mock("@/lib/media", () => ({
  PHONE: "",
  useMedia: (query: string) => screenOf.isPhone && /767|coarse/.test(query),
}));
const sessions: EditorSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close(); // or it saves during the next test
  vi.unstubAllGlobals();
});

const skip = vi.fn(async () => {});
const actions = {
  permissions: ["task.annotate"],
  leave: () => {},
  skip,
} as unknown as EditorActions;

/** One task with its frame, and what an editor puts into it. */
function opened(
  slots: { children: ReactNode; panel?: ReactNode } = { children: null },
): EditorSession {
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: { allow_skip: true } },
      item: { id: "i", key: "a.jpg", modality: "image", content: null, metadata: {} },
      response_order: [],
      former_parts: [],
      label_schema: { classes: [{ id: "car", name: "Car", color: "#2563EB", kinds: ["bbox"] }] },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  sessions.push(session);
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <ToastHost />
          <SessionProvider session={session}>
            <EditorActionsProvider value={actions}>
              <EditorFrame {...slots} />
            </EditorActionsProvider>
          </SessionProvider>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return session;
}
const CAR = { class_id: "car", kind: "bbox" as const, data: { x: 0, y: 0, w: 9, h: 9 } };
const refuse = (status: number, code: string, message: string) =>
  vi.stubGlobal("fetch", async () => Response.json({ code, message, fields: [] }, { status }));

/** Given a task that was lost while somebody labels, what is said depends on what the server says. */
it.each([
  [404, "Task not found", /The project was deleted, .* or your role was changed/, 0],
  [409, "This task is no longer assigned to you", /somebody else took it/, 1],
])("says why a task is lost after %i", async (status, message, why, buttons) => {
  const session = opened();
  refuse(status, "gone", message);
  session.add(CAR);
  await act(() => session.flush());
  expect(screen.getByRole("alert").textContent).toMatch(why);
  expect(screen.queryAllByRole("button", { name: "Label this" })).toHaveLength(buttons);
});

/** Given a task that the same person submitted in another tab, the way leads to the next one. */
it("says that it was submitted in another tab", async () => {
  const session = opened();
  refuse(409, "already_submitted", "You already submitted this task");
  session.add(CAR);
  await act(() => session.flush());
  expect(screen.queryByText("You submitted this in another tab")).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Go on to the next one" })).not.toBeNull();
  expect(screen.queryByRole("button", { name: /^Submit/ })).toBeNull();
});

/** Given the usual reasons for skipping, a click on one is enough. */
it("skips with one click on a reason", async () => {
  opened();
  fireEvent.click(screen.getByRole("button", { name: "Skip this task" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cannot be opened" })));
  expect(skip).toHaveBeenCalledExactlyOnceWith("Cannot be opened");
});

/** Given somebody who works with keys, a key asks for the reason, and Cmd+Enter skips. */
it("skips without the mouse", async () => {
  skip.mockClear();
  opened();
  fireEvent.keyDown(document.body, { key: "S", code: "KeyS", shiftKey: true });
  const why = await screen.findByRole("textbox", { name: "Why can it not be labeled?" });
  fireEvent.change(why, { target: { value: "Too dark" } });
  await act(async () => fireEvent.keyDown(why, { key: "Enter", ctrlKey: true }));
  expect(skip).toHaveBeenCalledExactlyOnceWith("Too dark");
});

/** Given a message with Undo about the labels, it goes with the next change, or with the task. */
it.each([
  ["a change", (session: EditorSession) => void session.add(CAR)],
  ["an undo", (session: EditorSession) => void session.undo()],
  ["closing the task", (session: EditorSession) => void session.close()],
])("takes a message about the labels away after %s", (_, act_) => {
  const session = opened();
  vi.stubGlobal("fetch", async () => Response.json({ version: 1, annotation_count: 1 }));
  session.add(CAR);
  act(() => say(session, "Deleted the track", { undo: true }));
  expect(screen.queryByText("Deleted the track")).not.toBeNull();
  act(() => act_(session));
  expect(screen.queryByText("Deleted the track")).toBeNull();
});

/** Given a phone on which the keyboard opened, only the field and what is written about stay. */
it("gives the room to the field in which somebody writes on a phone", async () => {
  screenOf.isPhone = true;
  opened({ children: <textarea aria-label="What is said" /> });
  const isSeen = (element: HTMLElement) => !element.closest(".hidden");
  const submit = screen.getByRole("button", { name: /^Submit/ });
  const title = screen.getByText("a.jpg");
  const field = screen.getByLabelText("What is said");
  const seen = () => [submit, title, field].map(isSeen);
  act(() => field.focus());
  expect(seen()).toEqual([true, true, true]);
  vi.stubGlobal("innerHeight", 420);
  fireEvent(window, new Event("resize"));
  expect(seen()).toEqual([false, false, true]);
  expect(document.activeElement).toBe(field);
  vi.stubGlobal("innerHeight", 844);
  fireEvent(window, new Event("resize"));
  expect(seen()).toEqual([true, true, true]);
  screenOf.isPhone = false;
});

/** Given a phone, the sheet is as high after the comments as it was before them. */
it("shows the work again when the comments are closed on a phone", () => {
  screenOf.isPhone = true;
  Object.assign(Range.prototype, { getBoundingClientRect: () => ({ height: 0 }) }); // not in jsdom
  opened({ children: null, panel: <p>Two labels</p> });
  const size = () => document.querySelector("[data-size]")!.getAttribute("data-size");
  const comments = () => fireEvent.keyDown(document.body, { key: "C", shiftKey: true });
  expect(size()).toBe("peek");
  comments();
  expect(size()).toBe("full");
  comments();
  expect(size()).toBe("peek");
  screenOf.isPhone = false;
});

/** Given a caret that an answer has put into a field, undo is about the answer until somebody types. */
it("takes the last step back from a field in which nobody has typed", () => {
  const session = opened({ children: <textarea aria-label="Why?" /> });
  const field = screen.getByLabelText("Why?");
  const undo = () => fireEvent.keyDown(field, { key: "z", ctrlKey: true });
  session.add(CAR);
  act(() => field.focus());
  fireEvent.input(field, { target: { value: "Because" } });
  expect(undo(), "the field takes back its own words").toBe(true);
  expect(session.state.labels.size).toBe(1);
  act(() => field.blur());
  act(() => field.focus());
  expect(undo()).toBe(false);
  expect(session.state.labels.size).toBe(0);
});

/** Given a question about the open task, its answer appears, and stays until somebody saw it. */
it("shows an answer that comes while the task is open", async () => {
  vi.stubGlobal("localStorage", { getItem: () => null }); // how wide the panel was
  const session = opened();
  const said = ["Is a van a car?", "Yes, it is", "And a bus?", "No"].map((body, i) => ({
    ...{ id: `c${i}`, body, author: { id: i % 2 ? "rev" : "me", name: i % 2 ? "Rev" : "Ann" } },
    ...{ anchor: null, resolved_at: null, created_at: "2026-12-29T10:00:00Z" },
  })) as Workspace["comments"];
  let written = 2;
  const told: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/me/answers")) return Response.json([{ task_id: "t" }]);
    if (pathname.endsWith("/tasks/t")) return Response.json({ comments: said.slice(0, written) });
    told.push(pathname);
    return new Response(null, { status: 204 });
  });
  expect(screen.queryByText(/answered your comment/)).toBeNull();
  act(() => session.setComments(said.slice(0, 1)));
  await screen.findByText("Rev answered your comment");
  expect(screen.queryByText("Yes, it is")).not.toBeNull();
  await vi.waitFor(() => expect(told).toEqual([expect.stringMatching(/comments\/seen$/)]));
  fireEvent.click(screen.getByRole("button", { name: "Hide" }));
  expect(screen.queryByText("Yes, it is")).toBeNull();
  // The next one comes while the comments are open, so it was seen there.
  const comments = () => fireEvent.keyDown(document.body, { key: "C", shiftKey: true });
  comments();
  written = 4;
  act(() => session.setComments(said.slice(0, 3)));
  await screen.findByText("No");
  comments();
  expect(screen.queryByText("No")).toBeNull();
  expect(screen.queryByText(/answered your comment/)).toBeNull();
});

/** Given somebody who has written something, Escape gives the keys back to the work. */
it("leaves a field with Escape", () => {
  const session = opened({ children: <textarea aria-label="Text" /> });
  const field = screen.getByLabelText("Text");
  act(() => field.focus());
  fireEvent.keyDown(field, { key: "Escape" });
  expect(document.activeElement).toBe(document.body);
  return session.close();
});
