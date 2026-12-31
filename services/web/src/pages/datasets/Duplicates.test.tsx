import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { ConfirmHost, ToastHost, TooltipProvider } from "@/ui";
import Duplicates from "./Duplicates";

vi.mock("@/shell/me", () => ({ useCan: () => true }));
vi.mock("./Dataset", () => ({ useThisDataset: () => ({ id: "d", name: "Street" }) }));
vi.mock("./Details", () => ({ Details: () => null }));

type Group = {
  exact: boolean;
  count: number;
  items: { id: string; key: string }[];
  stay: string[];
};
const group = (exact: boolean, ...names: string[]): Group => ({
  exact,
  count: names.length,
  stay: names.slice(0, 1),
  items: names.map((id) => ({ id, key: `${id}.jpg`, modality: "image", created_at: "2026-01-01" })),
});

/** A server on which the look-alikes are far down in the list of all, so they are not in it. */
const alike = [group(false, "a", "b", "c"), group(false, "d", "e")];
const others = [group(true, "x", "y")];
let kept: string[] = [];
let sent: Record<string, unknown> = {};
beforeEach(() => {
  kept = [];
  alike[0]!.stay = ["a"];
  sent = {};
  queries.clear();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    const what = pathname.split("/").at(-1)!;
    const body = request.method === "POST" ? await request.json() : {};
    const all = [...others, ...alike].filter((g) => !kept.includes(g.items[0]!.id));
    if (what === "duplicates") {
      const groups = all.filter((g) => searchParams.get("exact") !== "false" || !g.exact);
      const spare = groups.reduce((sum, g) => sum + g.count - 1, 0);
      const shown = searchParams.get("exact") === "false" ? groups : others;
      return Response.json({ groups: shown, group_count: groups.length, spare });
    }
    if (what === "spare") {
      const chosen = body.keep.flatMap((k: { item_ids: string[] }) => k.item_ids);
      const spare = all
        .filter((g) => body.exact !== false || !g.exact)
        .map((g) => {
          const stay = g.items.filter((i) => chosen.includes(i.id)).length;
          return g.count - Math.max(stay, 1);
        });
      return Response.json({ count: spare.reduce((sum, n) => sum + n, 0) });
    }
    if (what === "keep") kept.push(body.item_ids[0]);
    if (what === "unkeep") kept = [];
    if (what === "edit") sent = body;
    if (what === "keep") return Response.json({ undo: [{ id: "d", kept_with: null }] });
    if (what === "edit") return Response.json({ count: 3, undo: [] });
    return what === "facets" ? Response.json({ tags: [] }) : new Response(null, { status: 204 });
  });
});
afterEach(() => void vi.unstubAllGlobals());

const show = () =>
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <Duplicates />
          <ToastHost />
          <ConfirmHost />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

/** Given two chosen of three look-alikes, title, button and question say one fewer under All. */
it("counts what somebody chose in groups that are not loaded", async () => {
  show();
  await screen.findByText("4 items could go");
  fireEvent.click(screen.getByRole("radio", { name: "Look alike" }));
  await screen.findByRole("button", { name: "Keep a.jpg" });
  press("Keep b.jpg");
  press("Keep c.jpg");
  await screen.findByText("2 items could go");
  fireEvent.click(screen.getByRole("radio", { name: "All" }));
  await screen.findByText("3 items could go");
  press("Delete 3 items");
  const question = within(await screen.findByRole("dialog"));
  question.getByText("Delete 3 items?");
  fireEvent.click(question.getByRole("button", { name: "Delete 3 items" }));
  await screen.findByText("3 items deleted");
  expect(sent.keep).toEqual([{ exact: false, item_ids: ["b", "c"] }]);
});

/** Given a pair that stays, it leaves the list and the numbers at once. Undo brings it back. */
it("takes a group out of the list when all of it stays", async () => {
  show();
  fireEvent.click(await screen.findByRole("radio", { name: "Look alike" }));
  const pair = (await screen.findByText("2 that look alike")).closest("li")!;
  fireEvent.click(within(pair).getByRole("button", { name: "Keep all" }));
  expect(screen.queryByText("2 that look alike")).toBeNull();
  await screen.findByText("2 items could go");
  await act(async () => press("Undo"));
  await screen.findByText("2 that look alike");
  await waitFor(() => screen.getByText("3 items could go"));
});

/** Given two pictures that somebody kept and a third that joined them, only that one is to go. */
it("lets what was kept before stay, and a click adds to it", async () => {
  alike[0]!.stay = ["a", "b"];
  show();
  fireEvent.click(await screen.findByRole("radio", { name: "Look alike" }));
  const three = within((await screen.findByText("3 that look alike")).closest("li")!);
  three.getByRole("button", { name: "Delete 1" });
  fireEvent.click(three.getByRole("button", { name: "Keep c.jpg" }));
  expect(three.queryByRole("button", { name: /^Delete/ })).toBeNull();
});
