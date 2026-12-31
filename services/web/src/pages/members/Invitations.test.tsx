/** New links for people who were invited and have not joined yet. */
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { ConfirmHost, TooltipProvider } from "@/ui";
import { Invitations } from "./Invitations";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));
vi.mock("../settings/rights", () => ({ useRoles: () => ({ nameOf: (role: string) => role }) }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));
afterEach(() => void vi.unstubAllGlobals());

/** Given people who were invited to different things, one step makes all their links new. */
it("makes the links of everybody new at once, and keeps what each was invited to", async () => {
  const sent: { emails: string[]; role: string; project_ids: string[]; replace: boolean }[] = [];
  const at = new Date().toISOString();
  const waiting = [
    { email: "ada@example.com", role: "annotator", project_ids: ["p"], team: "Manila" },
    { email: "bo@example.com", role: "reviewer", project_ids: [], team: null },
    { email: "cy@example.com", role: "annotator", project_ids: ["p"], team: "Manila" },
  ].map((i) => ({ ...i, id: i.email, created_at: at, expires_at: at, emailed: false }));
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method !== "POST") return Response.json([]);
    const body = await request.json();
    sent.push(body);
    const link = "https://annotate.example.com/invite/x";
    return Response.json(body.emails.map((email: string) => ({ id: email, email, link })));
  });
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Invitations waiting={waiting} />
        <ConfirmHost />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "New links for all" }));
  fireEvent.click(await screen.findByRole("button", { name: "Make new links" }));
  await screen.findByRole("button", { name: "Copy all with addresses" });
  expect(screen.getAllByRole("button", { name: "Copy link" })).toHaveLength(3);
  expect(sent).toEqual([
    {
      emails: ["ada@example.com", "cy@example.com"],
      role: "annotator",
      project_ids: ["p"],
      team: "Manila",
      replace: true,
    },
    { emails: ["bo@example.com"], role: "reviewer", project_ids: [], team: null, replace: true },
  ]);
});
