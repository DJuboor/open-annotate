import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { http, queries } from "@/api/client";
import SignIn from "@/pages/auth/SignIn";
import { TooltipProvider } from "@/ui";
import { SignedIn } from "./me";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null }));
afterEach(() => {
  cleanup();
  queries.clear();
});

/** Given an account whose clock is another one on the server, this browser says once what it is here. */
it("tells the server what the clock shows here", async () => {
  const here = -new Date().getTimezoneOffset();
  let known = here + 60;
  const told: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET")
      return Response.json({ id: "a", utc_offset: known, organizations: [{ id: "o" }] });
    known = ((await request.json()) as { utc_offset: number }).utc_offset;
    told.push(`${request.method} ${new URL(request.url).pathname} ${known}`);
    return new Response(null, { status: 204 });
  });
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <SignedIn>Work</SignedIn>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("Work");
  await vi.waitFor(() => expect(told).toHaveLength(1));
  await vi.waitFor(() => expect(queries.isFetching()).toBe(0));
  expect(told).toEqual([`PUT /api/v1/me/clock ${here}`]);
});

/** Given a session that ends while a page is open, whatever it asks for next leads to signing in. */
it("asks to sign in again, and stays there", async () => {
  let isHere = true;
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.url.endsWith("/auth/status")) return Response.json({});
    if (!isHere) return Response.json({ code: "not_signed_in", message: "" }, { status: 401 });
    const utc_offset = -new Date().getTimezoneOffset();
    return Response.json({ id: "a", utc_offset, organizations: [{ id: "o" }] });
  });
  const router = createMemoryRouter([
    { path: "/", element: <SignedIn>Work</SignedIn> },
    { path: "/sign-in", element: <SignIn /> },
  ]);
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("Work");
  isHere = false;
  await http.GET("/me/work").catch(() => {});
  await screen.findByRole("heading", { name: "Sign in" });
  const left = vi.fn();
  router.subscribe(left);
  await vi.waitFor(() => expect(queries.isFetching()).toBe(0));
  await new Promise((after) => setTimeout(after, 100));
  expect(left).not.toHaveBeenCalled();
});
