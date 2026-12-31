import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { http, queries } from "@/api/client";
import { SignedIn } from "@/shell/me";
import SignIn from "./SignIn";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null }));

const FULL = "All places in the demo are taken. Try again in a few minutes";
let places = 1;
let isHere = false;

beforeEach(() => {
  queries.clear();
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/auth/status")) return Response.json({ demo: true });
    if (pathname.endsWith("/auth/visit")) {
      if (!places) return Response.json({ code: "demo_full", message: FULL }, { status: 503 });
      places -= 1;
      isHere = true;
    }
    if (!isHere) return Response.json({ code: "not_signed_in", message: "" }, { status: 401 });
    const utc_offset = -new Date().getTimezoneOffset();
    const visit = { until: "2027-01-01T12:00:00Z", to_try: [] };
    return Response.json({ id: "a", utc_offset, organizations: [{ id: "o" }], visit });
  });
});
afterEach(cleanup);

const show = (address: string) => {
  const work = <SignedIn>Work</SignedIn>;
  const routes = [
    { path: "/", element: work },
    { path: "/tasks/:taskId", element: work },
    { path: "/sign-in", element: <SignIn /> },
  ];
  const router = createMemoryRouter(routes, { initialEntries: [address] });
  render(
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
};

/** Given one free place, the link of the public site opens a copy, and the next visitor has to wait. */
it("opens a copy with one click, and says when there is no place", async () => {
  [places, isHere] = [1, false];
  show("/sign-in#start");
  await screen.findByText("Work");
  cleanup();
  queries.clear();
  isHere = false;
  show("/tasks/of-an-older-copy");
  fireEvent.click(await screen.findByRole("button", { name: "Open the demo" }));
  await screen.findByText(FULL);
  places = 1;
  fireEvent.click(await screen.findByRole("button", { name: "Open the demo" }));
  await screen.findByText("Work");
});

/** Given a visitor whose copy has ended, whatever the page asks for next leads to the explanation. */
it("says that a copy has ended, also in the middle of a task", async () => {
  [places, isHere] = [0, true];
  const router = show("/tasks/t");
  await screen.findByText("Work");
  isHere = false;
  await http.GET("/me/work").catch(() => {});
  await screen.findByText("Your copy of the demo has ended");
  const left = vi.fn();
  router.subscribe(left);
  await vi.waitFor(() => expect(queries.isFetching()).toBe(0));
  await new Promise((after) => setTimeout(after, 100));
  expect(left).not.toHaveBeenCalled();
});
