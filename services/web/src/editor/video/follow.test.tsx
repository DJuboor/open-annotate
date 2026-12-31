import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { http, type Schemas } from "@/api/client";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Track, Workspace } from "../types";
import { here } from "./acts";
import { useFollow } from "./follow";
import type { Playback } from "./player";
import { shapeAt, trackFrom } from "./tracks";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }) }));
vi.mock("@/api/client", async (original) => {
  const capabilities = [{ task: "track", modalities: ["video"], kinds: ["bbox"] }];
  return {
    ...(await original<object>()),
    api: { useQuery: () => ({ data: [{ id: "m", name: "Model", capabilities }] }) },
    http: { POST: vi.fn() },
  };
});

const box = (x: number) => ({ x, y: 10, w: 20, h: 20 });

it("follows several objects piece by piece, and leaves them as suggestions", async () => {
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Street", instructions: "", workflow: {} },
      item: { id: "i", key: "a.mp4", modality: "video", content: null },
      response_order: [],
      label_schema: { classes: [{ id: "car", name: "Car", color: "#D55E00", kinds: ["bbox"] }] },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  // Every object moves by a pixel in each frame.
  type Prompt = { box: [number, number]; frame: number; track_to: number };
  const asked: Prompt[] = [];
  const answer = async (_: string, { body }: { body: { prompt: Prompt } }) => {
    asked.push(body.prompt);
    const { box: from, frame, track_to } = body.prompt;
    const keyframes = [frame, track_to].map((at) => ({
      frame: at,
      shape: box(from[0] + at - frame),
    }));
    const data = { keyframes, end_frame: track_to };
    return { data: { annotations: [{ class_id: "car", kind: "bbox", data, confidence: 0.9 }] } };
  };
  vi.mocked(http.POST).mockImplementation(answer as never);
  const player = { at: 0, count: 100, open: (t: Track) => t, close: (t: Track) => t };
  const ids = [0, 200].map((x) =>
    session.add({ kind: "bbox", class_id: "car", data: trackFrom(0, box(x)) }),
  );
  session.select(ids);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SessionProvider session={session}>{children}</SessionProvider>
  );
  const { result } = renderHook(() => useFollow(), { wrapper });
  await act(() => result.current!.run(here(session, player as unknown as Playback)));

  expect(asked.slice(0, 2)).toMatchObject([
    { frame: 0, track_to: 30, box: [0, 10, 20, 20] },
    { frame: 30, track_to: 99, box: [30, 10, 20, 20] },
  ]);
  for (const [i, id] of ids.entries()) {
    const label = session.state.labels.get(id)!;
    expect(label).toMatchObject({ source: "model", edited: false, data: { end_frame: 99 } });
    expect(shapeAt(label.data as Track, 99)).toMatchObject(box(i * 200 + 99));
  }
  await session.close();
});
