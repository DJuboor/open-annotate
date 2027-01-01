import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { queries, type Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Suggestions } from "./Suggestions";

vi.mock("../Frame", () => ({ useEditorActions: () => ({ permissions: ["task.annotate"] }) }));
vi.mock("@/shell/project", () => ({ useProjectQuery: () => ({}) }));

afterEach(() => vi.unstubAllGlobals());

const box = (x: number) => ({ x, y: 0, w: 100, h: 100 });
const track = (x: number) => ({
  keyframes: [{ frame: 0, shape: box(x) }],
  end_frame: 90,
});
const found = (data: object) => ({
  id: "ignored",
  kind: "bbox",
  class_id: "car",
  data,
  attributes: {},
  source: "model",
  confidence: 0.9,
  edited: false,
});

it("looks through a video for everybody, and suggests what nobody has labeled", async () => {
  const mine = { ...found(track(0)), id: "mine", source: "human" };
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: {} },
      item: { id: "i", key: "a.mp4", modality: "video", content: null },
      label_schema: {
        classes: [
          { id: "car", name: "Car", color: "#2563EB", kinds: ["bbox"] },
          { id: "walk", name: "Crosswalk", color: "#9333EA", kinds: ["bbox"] },
        ],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [mine],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const about = { finds: ["car"], unknown: ["walk"], seconds: 9, model_connection_id: "m" };
  let now: object = { ...about, state: "none", progress: 0, annotations: [] };
  const answer = (body: unknown) => Response.json(body);
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    asked.push(`${request.method} ${pathname.replace("/api/v1", "")}`);
    if (request.method === "POST") now = { ...now, state: "looking", progress: 0.4 };
    return answer(pathname.endsWith("/find") ? now : []);
  });
  const session = new EditorSession(task.workspace());
  const page = render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <SessionProvider session={session}>
          <Suggestions />
        </SessionProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const button = await page.findByRole("button", { name: "Find and follow everything" });
  act(() => void fireEvent.keyDown(document.body, { key: "G", code: "KeyG", shiftKey: true }));
  expect(await page.findByText("40%")).toBeTruthy();
  expect(button.isConnected).toBe(false);
  expect(asked).toContain("POST /tasks/t/find");
  now = { ...about, state: "done", progress: 1, annotations: [track(0), track(500)].map(found) };
  await waitFor(() => expect(page.queryByText("1 suggestion to check")).not.toBeNull(), {
    timeout: 3000,
  });
  const [fresh] = [...session.state.labels.values()].filter((l) => l.source === "model");
  expect(fresh?.data).toEqual(track(500));
  expect([...session.state.selected]).toEqual([fresh?.id]);
  fireEvent.click(page.getByRole("button", { name: "All are right" }));
  expect(session.state.labels.get(fresh!.id)?.edited).toBe(true);
  await session.close();
});
