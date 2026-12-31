import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { queries, refresh } from "@/api/client";
import { useUploads } from "@/pages/datasets/uploads";
import { TooltipProvider } from "@/ui";
import { Activity, ReadAgain } from "./Activity";
import { type Job, JobProgress } from "./Jobs";

const { changed } = vi.hoisted(() => ({ changed: vi.fn() }));
vi.mock("@/pages/projects/tasks/data", () => ({ tasksChanged: changed }));
vi.mock("./me", () => ({ useOrg: () => ({ id: "o" }) }));
afterEach(() => {
  vi.unstubAllGlobals();
  queries.clear();
});

/** Given a job that changes the tasks of a project, their numbers are read again once it ends. */
it("has pages read their numbers again when work in the background is over", async () => {
  let items = [
    { id: "j", project_id: "p", kind: "project.workflow", state: "running", progress: 0 },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ items, next: null }));
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Activity side="right" />
        <ReadAgain />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: /1 thing in the background/ });
  expect(changed).not.toHaveBeenCalled();
  items = [];
  await refresh("/orgs/{org_id}/jobs");
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
});

/** Given work that waits on a server without a worker, the page says so instead of waiting on. */
it("says when nobody does the work in the background", async () => {
  const items = [{ id: "j", kind: "batch.fill", state: "queued", progress: 0, created_at: "2027" }];
  vi.stubGlobal("fetch", async () => Response.json({ items, next: null, no_worker: true }));
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Activity side="right" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Background work is not running" }));
  await screen.findByText(/not running on this server\. Tell whoever runs it/);
  expect(screen.queryByText("Waiting to start")).toBeNull();
});

/** Given an upload that is finished and a training at 10%, the ring says 10%, and not 55%. */
it("shows how far what still runs is", async () => {
  useUploads.setState({ uploads: [{ id: "u", state: "finished", failed: [] } as never] });
  const items = [{ id: "j", kind: "project.train", state: "running", progress: 0.1 }];
  vi.stubGlobal("fetch", async () => Response.json({ items, next: null }));
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Activity side="right" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "1 thing in the background, 100%" });
  await screen.findByRole("button", { name: "1 thing in the background, 10%" });
  useUploads.setState({ uploads: [] });
});

/** Given a map that waits for more files, it says so without a share. Once it runs, it has one. */
it("shows how far work is only once it has started", () => {
  const job = { kind: "dataset.map", state: "queued", progress: 0, message: "Starts later" };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queries}>{children}</QueryClientProvider>
  );
  const { container, rerender } = render(<JobProgress job={job as Job} />, { wrapper });
  expect(container.textContent).toBe("Making the mapStarts later");
  rerender(<JobProgress job={{ ...job, state: "running", message: "2 read" } as Job} />);
  expect(container.textContent).toBe("Making the map2 read0%");
});
