import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import People from "./People";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));
vi.mock("@/shell/project", () => ({ useProject: () => ({ id: "p" }) }));

const invitation = (email: string, project: string) => ({
  id: email,
  email,
  role: "annotator",
  created_at: "2026-01-01T00:00:00Z",
  expires_at: "2999-01-01T00:00:00Z",
  project_ids: [project],
});

beforeEach(() => {
  queries.clear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async ({ url }: Request) =>
    Response.json(
      url.endsWith("/invitations")
        ? [invitation("lea@example.com", "p"), invitation("omar@example.com", "another")]
        : [],
    ),
  );
});
afterEach(() => void vi.unstubAllGlobals());

/** Given somebody who was invited to this project, its page says so instead of "Nobody was added". */
it("lists those who were invited to this project", async () => {
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <People />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("lea@example.com");
  expect(screen.queryByText("omar@example.com")).toBeNull();
  expect(screen.queryByText("Nobody was added yet")).toBeNull();
});

/** Given a name from imported labels, saying which member it is gives them what is under it. */
it("asks which member a name from imported labels is", async () => {
  const jo = { id: "jo", name: "Jo Berg", email: "jo@example.com", has_account: true };
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { url } = request;
    if (request.method === "PUT") {
      sent.push([new URL(url).pathname, await request.json()]);
      return Response.json({ tasks: 27, left: 0 });
    }
    if (url.endsWith("/names")) return Response.json([{ id: "n6", name: "User 6", tasks: 27 }]);
    return Response.json(url.endsWith("orgs/o/members") ? [{ role: "annotator", user: jo }] : []);
  });
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <People />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Link User 6 to a member…" }));
  fireEvent.click(await screen.findByRole("option", { name: /Jo Berg/ }));
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  const path = "/api/v1/projects/p/names/n6";
  await waitFor(() => expect(sent).toEqual([[path, { user_id: "jo" }]]));
});

/** Given people of two teams with names that are alike, typing a team finds those who are in it,
 * with their addresses, and one button adds them all. */
it("adds everybody of a team at once", async () => {
  let sent: unknown;
  const member = (id: string, team: string) => ({
    user: { id, name: "Ana Matos", email: `${id}@example.com` },
    role: "annotator",
    team,
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "POST") {
      sent = await request.json();
      return new Response(null, { status: 204 });
    }
    if (request.url.endsWith("/orgs/o/members"))
      return Response.json([member("1", "Manila"), member("2", "Lisbon"), member("3", "Manila")]);
    return Response.json([]);
  });
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <MemoryRouter>
          <People />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add people" }));
  const field = screen.getByRole("combobox", { name: "Name, email or team" });
  fireEvent.change(field, { target: { value: "manila" } });
  expect(screen.getAllByText(/@example.com$/).map((e) => e.textContent)).toEqual([
    "1@example.com",
    "3@example.com",
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Add all 2" }));
  await vi.waitFor(() => expect(sent).toEqual({ user_ids: ["1", "3"], role: null }));
});
