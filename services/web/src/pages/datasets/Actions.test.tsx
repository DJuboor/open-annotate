import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { ToastHost, TooltipProvider } from "@/ui";
import { Actions } from "./Actions";

vi.mock("@/shell/me", () => ({ useCan: () => false }));
afterEach(() => void vi.unstubAllGlobals());

/** Given chosen photos, whoever shows them hears that a tag was added, and can let go of them. */
it("says when a tag was added", async () => {
  vi.stubGlobal("fetch", async (request: Request) =>
    Response.json(request.url.includes("/facets") ? { tags: [["beach", 3]] } : { count: 2 }),
  );
  const changed = vi.fn();
  const choice = { selection: { item_ids: ["a", "b"] }, size: 2, clear: vi.fn() };
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <Actions dataset={{ id: "d" } as never} choice={choice} onChanged={changed} />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /Add tag/ }));
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("option", { name: /beach/ }));
  expect(changed).toHaveBeenCalledOnce();
});

/**
 * Given two items filtered by harbor, a new tag offers to take harbor off the same two, and Undo
 * then takes back both. A photo in two groups has two former tags. Of more, nobody can say.
 */
it.each([
  { grouped: [], address: "/?tag=harbor", offered: ["Remove harbor"] },
  { grouped: ["harbor"], address: "/?tag=set", offered: ["Remove harbor", "Remove set"] },
  { grouped: ["harbor", "sea"], address: "/?tag=set", offered: [] },
  { grouped: ["beach"], address: "/?tag=beach", offered: [] },
])("offers to remove the former tag: $offered", async ({ grouped, address, offered }) => {
  const sent: { what: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const what = request.url.split("/").at(-1)!;
    if (what === "facets") return Response.json({ tags: [["beach", 3]] });
    const body = await request.json();
    sent.push({ what, body });
    const undo = { id: "a", add_tags: [], remove_tags: [], metadata: {} };
    return what === "restore"
      ? new Response(null, { status: 204 })
      : Response.json({
          count: 2,
          undo: [
            body.action === "add_tags"
              ? { ...undo, remove_tags: ["beach"] }
              : { ...undo, add_tags: ["harbor"] },
          ],
        });
  });
  const filter = { points: { map_id: "m", bits: "" }, without_tags: ["beach", "sea"] };
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[address]}>
          <Actions
            dataset={{ id: "d" } as never}
            choice={{ selection: { filter }, size: 2, clear: vi.fn() }}
            grouped={grouped}
          />
          <ToastHost />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /Add tag/ }));
  fireEvent.click(await screen.findByRole("option", { name: /beach/ }));
  await screen.findByText("2 items tagged beach");
  const offers = screen.queryAllByRole("button", { name: /^Remove (?!tag)/ });
  expect(offers.map((button) => button.textContent)).toEqual(offered);
  if (!offers.length) return;
  fireEvent.click(offers[0]!);
  await screen.findByText("2 items moved from harbor to beach");
  expect(sent.at(-1)!.body).toMatchObject({
    action: "remove_tags",
    tags: ["harbor"],
    items: { filter: { ...filter, tags: ["beach"], without_tags: ["sea"] } },
  });
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await screen.findByText("1 item as before");
  expect(sent.at(-1)!.body.items).toMatchObject([
    { id: "a", add_tags: ["harbor"], remove_tags: ["beach"] },
  ]);
});
