import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { changeAt, workAt } from "./addresses";
import { EditorPage, QueuePage } from "./EditorPage";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }) }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));
vi.mock("./session", () => ({
  EditorSession: class {
    restore = () => new Promise(() => {}); // the editor itself is tested elsewhere
    close = async () => true;
  },
}));
afterEach(() => void vi.unstubAllGlobals());

const Address = () => {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
};
const open = (address: string) =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter initialEntries={[address]}>
        <TooltipProvider>
          <Address />
          <Routes>
            <Route path="/projects/:projectId/label" element={<QueuePage />} />
            <Route path="/tasks/:taskId" element={<EditorPage />} />
          </Routes>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

/** Given a link to work on a task of a group, it is taken once, and the address keeps the group. */
it.each([
  [workAt("t", "annotate", "g"), "annotate", "claim", "&group=g"],
  [changeAt("t"), "review", "change", ""],
])("takes the task of %s", async (address, stage, how, group) => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    asked.push(new URL(request.url).pathname);
    return request.method === "POST"
      ? Response.json({ task: { id: "t" }, work: { stage }, others: [] })
      : new Promise(() => {});
  });
  open(address);
  await waitFor(() =>
    expect(document.querySelector("output")?.textContent).toBe(`/tasks/t?stage=${stage}${group}`),
  );
  expect(asked.filter((path) => path.endsWith(how))).toHaveLength(1);
});

/** Given no task to show, there is a way to the own work, and "Try again" only where it can help. */
it.each([
  ["/projects/p/label", 409, "project_archived", false],
  ["/tasks/t", 404, "not_found", false],
  ["/tasks/t", 500, "error", true],
])("leads away from %s after %i", async (address, status, code, again) => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ code, message: "No", fields: [] }, { status }),
  );
  open(address);
  const back = await screen.findByRole("link", { name: "To your work" });
  expect(back.getAttribute("href")).toBe("/");
  expect(!!screen.queryByRole("button", { name: "Try again" })).toBe(again);
});
