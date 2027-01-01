/** Given a column too narrow for two texts beside each other, which responses are in sight. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Comparison } from "./Comparison";
import { comparedIn, partsOf, readContent } from "./content";
import { ChatProvider } from "./context";
import { Flow } from "./flow";

afterEach(cleanup);

function open(isBeside: boolean): void {
  const item = {
    messages: [{ role: "user", content: "Summarize it" }],
    responses: [
      { id: "x", content: "The long one" },
      { id: "y", content: "The short one" },
    ],
  };
  const session = new EditorSession({
    ...{ task: { id: "t", state: "todo", round: 1 }, project: { id: "p", workflow: {} } },
    item: { id: "i", key: "one", modality: "chat", content: item, metadata: {} },
    ...{ label_schema: { questions: [] }, work: null },
    ...{ annotations: [], others: [], comments: [] },
  } as unknown as Workspace);
  const content = readContent(item);
  const order = content.responses;
  const parts = partsOf(content, order, []);
  const flow = new Flow(session, parts, parts, comparedIn(content, order));
  const chat = { flow, content, order, questions: [], names: [], formatted: false, marking: false };
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <ChatProvider value={chat}>
          <Comparison width={500} isBeside={isBeside} comparing={false} reference={false} />
        </ChatProvider>
      </SessionProvider>
    </TooltipProvider>,
  );
}

it("shows all responses below each other beside a document, and else one at a time", () => {
  open(true);
  expect(screen.getByText("The long one")).toBeTruthy();
  expect(screen.getByText("The short one")).toBeTruthy();
  cleanup();
  open(false);
  expect(screen.getByText("The long one")).toBeTruthy();
  expect(screen.queryByText("The short one")).toBeNull();
});
