import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { bitsOf, listBits, toBase64 } from "@/map/bits";
import type { MapStatus, Scope } from "./data";
import { MapStage } from "./MapStage";
import { type MapState, useMapState } from "./state";

vi.mock("@/lib/theme", () => ({ useIsDark: () => false }));
vi.mock("@/shell/me", () => ({}));
vi.mock("./Board", () => ({ Board: () => null }));

const SCOPE: Scope = { kind: "dataset", id: "d", modality: "image" };
const FILTER = {};
afterEach(() => void vi.unstubAllGlobals());

const around = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queries}>
    <MemoryRouter>{children}</MemoryRouter>
  </QueryClientProvider>
);

/** Given a map of four, nothing is asked while all are there. One is deleted: it is not shown. */
it("leaves out points whose item was deleted, and asks for them only then", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const what = request.url.split("/").at(-1)!.split("?")[0]!;
    asked.push(what);
    const numbers = (bytes: number) => toBase64(new Uint8Array(bytes));
    if (what === "points")
      return Response.json({
        count: 4,
        places: numbers(16),
        region_of: numbers(8),
        oddness: numbers(4),
      });
    if (what === "find")
      return Response.json({ count: 3, bits: toBase64(bitsOf(4, [0, 1, 3])), best: [], named: 0 });
    return Response.json([]);
  });
  const status = (placed: number) =>
    ({ placed, map: { id: "m", count: 4, aspect: 1, regions: [] } }) as unknown as MapStatus;
  const [before, after] = [status(4), status(3)];
  const { result, rerender } = renderHook(
    ({ status }) => useMapState(SCOPE, status, FILTER, false),
    { wrapper: around, initialProps: { status: before } },
  );
  await waitFor(() => expect(result.current?.total).toBe(4));
  expect(asked).not.toContain("find");

  rerender({ status: after });
  expect(result.current, "the map stays until it is known").not.toBeNull();
  await waitFor(() => expect(result.current?.total).toBe(3));
  expect([...listBits(result.current!.shown)]).toEqual([0, 1, 3]);
});

/**
 * Given an opened group of three, one is chosen in it and let go: the group is still open and the
 * others step back. Escape lets go of what is chosen first, then closes the group.
 */
it("keeps a group open while something in it is chosen", async () => {
  const numbers = (array: Uint8Array | Uint16Array) => toBase64(new Uint8Array(array.buffer));
  const points = {
    count: 5,
    places: numbers(new Uint16Array(10)),
    region_of: numbers(new Uint16Array([0, 1, 0, 1, 0])),
    oddness: numbers(new Uint8Array(5)),
  };
  vi.stubGlobal("fetch", async (request: Request) =>
    Response.json(request.url.includes("/points") ? points : []),
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  const status = {
    placed: 5,
    map: { id: "groups", count: 5, aspect: 1, regions: [] },
  } as unknown as MapStatus;
  let map: MapState | null = null;
  function Page() {
    map = useMapState(SCOPE, status, FILTER, false);
    const rest = {
      hasText: false,
      label: "Items",
      filters: [],
      switcher: null,
      onDetails: vi.fn(),
    };
    return map && <MapStage {...rest} map={map} home="All items" area="What is chosen" />;
  }
  render(<Page />, { wrapper: around });
  await screen.findByText("All items");
  const bright = () => map!.bright && [...listBits(map!.bright)];

  act(() => map!.setGroup(0));
  act(() => map!.setArea(bitsOf(5, [2])));
  expect(screen.getByText("What is chosen")).toBeTruthy();
  expect(bright()).toEqual([0, 2, 4]);

  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByText("All items")).toBeTruthy();
  expect(bright()).toEqual([0, 2, 4]);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(bright()).toBeNull();
});
