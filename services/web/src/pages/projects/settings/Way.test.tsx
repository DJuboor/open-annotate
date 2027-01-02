import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { ConfirmHost, TooltipProvider } from "@/ui";
import { NEW_WORKFLOW } from "../workflow";
import { TheWay } from "./Way";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));
vi.mock("@/shell/project", () => ({
  useProject: () => ({ id: "p", modality: "image", progress: { done: 0, todo: 10, total: 10 } }),
}));
vi.mock("@/shell/Jobs", () => ({ useJob: () => undefined, isRunning: () => false }));

beforeEach(() => {
  queries.clear();
  vi.stubGlobal("fetch", async (request: Request) => {
    if (!request.url.endsWith("/tasks/count")) return Response.json([]);
    // One person finished seven images. Ten are open, of which one person has labeled four.
    const { filter } = await request.json();
    if (filter.states?.[0] === "done") return Response.json({ total: 7 });
    return Response.json({ total: filter.fewer_people_than === 1 ? 6 : 10, in_hands: 0 });
  });
});
afterEach(() => void vi.unstubAllGlobals());

function showTheWay() {
  const change = vi.fn();
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <TheWay flow={{ ...NEW_WORKFLOW, labels_per_item: 2 }} onChange={change} />
        </MemoryRouter>
        <ConfirmHost />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return change;
}

/** Given images that one of two people has labeled, one person per item finishes them.
 * The message after it says which work changes. */
it("asks before fewer people per item finish what waits for more", async () => {
  const change = showTheWay();
  fireEvent.click(screen.getByRole("button", { name: "One person less" }));
  await screen.findByText(/Enough people have labeled 4 images already/);
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ask only one person" }));
  await vi.waitFor(() => expect(change).toHaveBeenCalledOnce());
  expect(change.mock.calls[0]).toEqual([
    { labels_per_item: 1 },
    "One person labels each item from now on, also in the 10 open tasks. Labels are kept",
  ]);
});

/** Given images that one person finished alone, a second one can be asked about them as well. */
it("asks more people about what fewer have finished, once somebody says so", async () => {
  showTheWay();
  fireEvent.click(await screen.findByRole("button", { name: /Ask about 7 finished/ }));
  await screen.findByText(/until 2 people have labeled each\. What others submitted stays/);
  const sent = vi.fn();
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.url.endsWith("/tasks/edit")) sent(await request.json());
    return Response.json({ matched: 7, changed: 7, left: {}, job: null, total: 0 });
  });
  fireEvent.click(screen.getByRole("button", { name: "Ask more people" }));
  await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
  expect(sent.mock.calls[0]![0]).toMatchObject({
    action: "reopen",
    filter: { states: ["done"], fewer_people_than: 2 },
  });
});
