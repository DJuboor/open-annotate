import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { SignedIn } from "./me";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null }));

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
