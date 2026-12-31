import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { ConfirmHost, ToastHost, TooltipProvider } from "@/ui";
import { useMemberActions } from "./actions";

let mayManageKeys = true;
vi.mock("@/shell/me", () => ({
  useOrg: () => ({ id: "o", role: "owner", permissions: [] }),
  useMe: () => ({ id: "me" }),
  useCan: (right: string) => right !== "keys.manage" || mayManageKeys,
}));
beforeEach(() => queries.clear());
afterEach(() => void vi.unstubAllGlobals());

const dmitri = { id: "d", name: "Dmitri", email: "dmitri@example.com" };
const key = (name: string, by: string, service = true) => ({
  id: name,
  name,
  created_by: { id: by },
  acts_as: { email: service ? "x@service.invalid" : "dmitri@example.com" },
});

function Remove() {
  const { remove } = useMemberActions();
  return (
    <button type="button" onClick={() => void remove({ user: dmitri })}>
      Try
    </button>
  );
}

const open = { open_tasks: 0, let_in_by: null, projects: [] as unknown[] };

function show(member = open, work?: unknown): string[] {
  const deleted: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "DELETE") {
      deleted.push(new URL(request.url).search);
      return new Response(null, { status: 204 });
    }
    return Response.json(
      request.url.endsWith("/api-keys")
        ? [key("Export", "d"), key("Sync", "d"), key("Other", "e"), key("Mine", "d", false)]
        : request.url.endsWith("/open-work")
          ? work
          : member,
    );
  });
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <Remove />
          <ConfirmHost />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("Try"));
  return deleted;
}

/** Given somebody who made two keys for programs, the question names them and takes them along. */
it.each([
  [true, "?revoke_keys=true"],
  [false, "?revoke_keys=false"],
])("with the tick at %s it removes them with %s", async (ticked, search) => {
  mayManageKeys = true;
  const deleted = show();
  const box = await screen.findByLabelText("Also revoke the 2 keys that Dmitri made");
  expect(screen.getByRole("dialog").textContent).toContain("Export and Sync");
  if (!ticked) fireEvent.click(box);
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await vi.waitFor(() => expect(deleted).toEqual([search]));
});

/** Given open tasks in two projects, a colleague who is in one gets those, and the rest is named. */
it("gives open tasks to a colleague and says which ones cannot be", async () => {
  const esther = { id: "e", name: "Esther Pinto", email: "esther@example.com" };
  const projects = [
    { project_id: "a", tasks: 150 },
    { project_id: "b", tasks: 50 },
  ];
  const work = { projects, people: [{ user: esther, projects: projects.slice(0, 1) }] };
  const names = [
    { id: "a", name: "Street cameras" },
    { id: "b", name: "Harbors" },
  ];
  mayManageKeys = false;
  const deleted = show({ ...open, open_tasks: 200, projects: names }, work);
  fireEvent.click(await screen.findByLabelText("Their 200 open tasks"));
  fireEvent.click(await screen.findByRole("option", { name: /Esther Pinto/ }));
  await screen.findByText(
    "50 tasks in Harbors go back to the queue, because Esther cannot do them.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await vi.waitFor(() => expect(deleted).toEqual(["?revoke_keys=false&give_to=e"]));
});

/** Given somebody who may not manage keys, they read that such keys go on working. */
it("says who can revoke the keys of others", async () => {
  mayManageKeys = false;
  const deleted = show();
  await screen.findByText(/until somebody who manages keys revokes them/);
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await vi.waitFor(() => expect(deleted).toEqual(["?revoke_keys=false"]));
});

/** Given people of different teams who are put into one, "Undo" gives each the team they had. */
it("puts people into a team, and back into those they had", async () => {
  const sent: { user_ids: string[]; team: string | null }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method !== "PATCH") return Response.json([]);
    sent.push(await request.json());
    return new Response(null, { status: 204 });
  });
  const people = [
    ["a", "Lisbon"],
    ["b", null],
    ["c", "Manila"],
  ].map(([id, team]) => ({ user: { id, name: id }, team }) as never);
  function Move() {
    const { setTeam } = useMemberActions();
    return (
      <button type="button" onClick={() => void setTeam(people, "Manila")}>
        Move
      </button>
    );
  }
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <Move />
          <ToastHost />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  await screen.findByText("3 people are in Manila now");
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await vi.waitFor(() =>
    expect(sent).toEqual([
      { user_ids: ["a", "b", "c"], team: "Manila" },
      { user_ids: ["a"], team: "Lisbon" },
      { user_ids: ["b"], team: null },
    ]),
  );
});
