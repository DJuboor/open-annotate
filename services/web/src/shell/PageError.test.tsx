import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { PageError } from "./PageError";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits for a connection before it loads a page again whose code is not there", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, reload });
  const healthz = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", healthz.mockResolvedValue({ ok: true }));
  const lazy = () => Promise.reject(new TypeError("error loading dynamically imported module"));
  const routes = [{ path: "/", lazy, errorElement: <PageError />, hydrateFallbackElement: <i /> }];
  render(<RouterProvider router={createMemoryRouter(routes)} />);

  await screen.findByText("No connection to the server");
  expect(reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(reload).toHaveBeenCalledOnce();
});
