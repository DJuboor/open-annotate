import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SamplesButton } from "./Samples";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }) }));
afterEach(() => void vi.unstubAllGlobals());

/** Given somebody with projects who opens the samples and clicks a button, returns what is added. */
async function added(button: string) {
  queries.clear();
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("matchMedia", () => media);
  let sent: unknown;
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "POST") {
      sent = await request.json();
      return Response.json({ id: "j" }, { status: 202 });
    }
    const about = { modality: "text", item_count: 20, summary: "Short texts", covers: [] };
    return Response.json([
      { id: "emotions", name: "Emotions", ...about },
      { id: "news", name: "News", ...about, summary: "Articles" },
    ]);
  });
  const routes = [
    { path: "/projects/new", element: <SamplesButton /> },
    { path: "/", element: "Home" },
  ];
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <RouterProvider
          router={createMemoryRouter(routes, { initialEntries: ["/projects/new"] })}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("Sample projects"));
  await screen.findByText("Short texts");
  fireEvent.click(screen.getByRole("button", { name: button }));
  await screen.findByText("Home"); // where they appear
  cleanup();
  return sent;
}

it("adds all samples, or the one that somebody clicks", async () => {
  expect(await added("Add 2 sample projects")).toEqual({ sample_ids: ["emotions", "news"] });
  expect(await added("Add News")).toEqual({ sample_ids: ["news"] });
});
