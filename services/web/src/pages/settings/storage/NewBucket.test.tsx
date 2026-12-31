import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { NewBucket } from "./NewBucket";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));
afterEach(() => void vi.unstubAllGlobals());

/** Given an address that is not one, the step where it was typed says so and stays open. */
it("says what is wrong with the place before it asks for keys", async () => {
  const noMatch = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", () => noMatch);
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", async (request: Request) => {
    const { endpoint_url } = await request.json();
    if (endpoint_url.startsWith("https://")) return new Response(null, { status: 204 });
    const message = "This is not a complete address, such as https://example.com";
    const fields = [{ path: "endpoint_url", message }];
    return Response.json({ code: "invalid", message, fields }, { status: 422 });
  });
  const router = createMemoryRouter([{ path: "/", element: <NewBucket connections={[]} /> }]);
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  fireEvent.click(screen.getByText("S3-compatible"));
  press("Continue");
  const endpoint = await screen.findByLabelText("Endpoint");
  fireEvent.change(endpoint, { target: { value: "minio.example.com:9000" } });
  fireEvent.change(screen.getByLabelText("Bucket"), { target: { value: "photos" } });
  press("Continue");
  await screen.findByText(/not a complete address/);
  fireEvent.change(endpoint, { target: { value: "https://minio.example.com:9000" } });
  press("Continue");
  await screen.findByText("Let OpenAnnotate in");
});
