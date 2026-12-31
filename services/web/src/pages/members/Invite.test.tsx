import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { Invite, PasswordLink } from "./Invite";

vi.mock("@/shell/me", () => ({
  useOrg: () => ({ id: "o", role: "owner", permissions: [] }),
  useCan: () => true,
}));
const isStatus = (request: Request) => request.url.endsWith("/auth/status");
const status = (public_url: string) => Response.json({ public_url });
beforeEach(() => queries.clear());
afterEach(() => void vi.unstubAllGlobals());

/** Given the projects of an organization, the only one that runs is chosen for new people. */
it.each([
  [1, ["p1"]],
  [2, []],
])("with %i projects, people are invited to %j", async (n, expected) => {
  let sent: { project_ids: string[] } | undefined;
  const projects = [1, 2].slice(0, n).map((i) => ({ id: `p${i}`, name: `P${i}`, covers: [] }));
  vi.stubGlobal("fetch", async (request: Request) => {
    if (isStatus(request)) return status("https://annotate.example.com");
    if (request.method === "POST") sent = await request.json();
    return Response.json(
      request.method === "GET" && request.url.endsWith("/projects")
        ? [...projects, { id: "old", name: "Old", covers: [], archived_at: "2026-01-01" }]
        : [],
    );
  });
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Invite members={[]} onClose={() => {}} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("P1");
  const text = screen.getByLabelText("Email addresses");
  fireEvent.change(text, { target: { value: "ada@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Invite 1 person" }));
  await vi.waitFor(() => expect(sent?.project_ids).toEqual(expected));
});

/** Given people who are here or invited, only the others are invited and the links stay until
 * somebody has copied them. That others could not open them is said before there are any. */
it("leaves out who is invited already, and keeps the new links in view", async () => {
  let sent: { emails: string[] } | undefined;
  const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const row = { role: "annotator", project_ids: [], created_at: at(-1), emailed: false };
  vi.stubGlobal("fetch", async (request: Request) => {
    if (isStatus(request)) return status("http://localhost:8080");
    if (request.method === "POST") {
      sent = await request.json();
      const link = "https://annotate.example.com/invite/x";
      return Response.json(
        sent!.emails.map((email) => ({ ...row, id: email, email, link, expires_at: at(7) })),
      );
    }
    return Response.json(
      request.url.endsWith("/invitations")
        ? [
            { ...row, id: "1", email: "bob@example.com", expires_at: at(3) },
            { ...row, id: "2", email: "old@example.com", expires_at: at(-1) },
          ]
        : [],
    );
  });
  Object.assign(navigator, { clipboard: { writeText: async () => {} } });
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Invite members={[]} onClose={onClose} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("Their links would open on this computer only");
  const list = "ada@example.com, Bob@example.com, old@example.com";
  fireEvent.change(screen.getByLabelText("Email addresses"), { target: { value: list } });
  await screen.findByText(/^Invited already, so left out: bob@example\.com\. New links/);
  fireEvent.click(screen.getByRole("button", { name: "Invite 2 people" }));
  await screen.findByText("Send these links yourself");
  expect(sent?.emails).toEqual(["ada@example.com", "old@example.com"]);

  const pressEscape = () => fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  const [first, second] = screen.getAllByRole("button", { name: "Copy link" });
  pressEscape();
  fireEvent.click(first!);
  await screen.findByRole("button", { name: "Copied" });
  pressEscape();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(second!);
  await vi.waitFor(() => {
    pressEscape();
    expect(onClose).toHaveBeenCalled();
  });
});

/** Given a link that others cannot open, or a name that was mistyped, whoever sends it reads that. */
it.each([
  ["http://localhost:8080/reset/x", "Opens on this computer only"],
  ["http://127.0.0.1:8080/reset/x", "Opens on this computer only"],
  ["https://annotate.example.com/reset/x", undefined],
  [
    "https://anotate.example.com/reset/x",
    "Links lead to anotate.example.com, and you are at annotate.example.com",
  ],
])("says where %s leads", (link, said) => {
  vi.stubGlobal("location", new URL("https://annotate.example.com/members"));
  render(
    <TooltipProvider>
      <PasswordLink name="Bob" link={link} onClose={() => {}} />
    </TooltipProvider>,
  );
  expect(screen.queryByText(/^(Opens on|Links lead to) /)?.textContent).toBe(said);
  vi.unstubAllGlobals();
});
