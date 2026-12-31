import { afterEach, expect, it, vi } from "vitest";
import * as ui from "@/ui";
import { takeOut } from "./membership";

vi.mock("@/ui", () => ({ confirm: vi.fn(async () => false), toast: vi.fn(), toastError: vi.fn() }));
afterEach(() => void vi.unstubAllGlobals());

it("takes somebody out at once and offers to undo it, and asks only when they have work", async () => {
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return Response.json({ projects: [], people: [] });
    const body = await request.text();
    sent.push(`${request.method} ${new URL(request.url).pathname} ${body}`.trim());
    return request.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({});
  });
  const [project, user] = [
    { id: "p", name: "Cars" },
    { id: "u", name: "Ann" },
  ];
  await takeOut(project, user, { role: "reviewer", open_tasks: 0 });
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(sent).toEqual(["DELETE /api/v1/projects/p/members/u"]);

  const [, undo] = vi.mocked(ui.toast).mock.calls[0] as [string, { label: string; run(): void }];
  expect(undo.label).toBe("Undo");
  undo.run();
  await vi.waitFor(() =>
    expect(sent[1]).toBe('POST /api/v1/projects/p/members {"user_ids":["u"],"role":"reviewer"}'),
  );

  await takeOut(project, user, { role: null, open_tasks: 2 });
  expect(ui.confirm).toHaveBeenCalledOnce();
  expect(sent).toHaveLength(2);
});
