import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { queries, type Schemas } from "@/api/client";
import { useActiveShortcuts } from "@/lib/shortcuts";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { Relations } from "../panels/Relations";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Keys } from "./Keys";
import type { Tape } from "./tape";
import { TapeContext } from "./useTape";

vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));

it("leaves every action a key when the project has relations and the recording has channels", async () => {
  vi.stubGlobal("localStorage", { getItem: () => null });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Calls", instructions: "", workflow: {} },
      item: { id: "i", key: "a.wav", modality: "audio", content: null },
      response_order: [],
      label_schema: {
        classes: [{ id: "speech", name: "Speech", color: "#2563EB", kinds: ["segment"] }],
        relations: [
          { id: "answers", name: "answers" },
          { id: "voice", name: "same voice", means: "same" },
        ],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const store = createStore(() => ({ channels: ["left", "right"] }));
  const tape = { isMarked: true, numbered: new Map(), classes: [], store } as unknown as Tape;
  let help: string[] = [];
  const Help = () => {
    help = useActiveShortcuts().flatMap(([, shortcuts]) => shortcuts.map((s) => s.label!));
    return null;
  };
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <SessionProvider session={session}>
          <TapeContext value={tape}>
            <Relations />
            <Keys wave={null} />
          </TapeContext>
          <Help />
        </SessionProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  expect(help).toEqual(
    expect.arrayContaining([
      "Link to another label, or pair after pair",
      "These are the same thing",
      "Play the selected segment",
      "Hear the next channel alone, then all again",
    ]),
  );
  await session.close();
});
