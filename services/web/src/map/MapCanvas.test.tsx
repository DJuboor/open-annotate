import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { bitsOf } from "./bits";
import { MapCanvas, type MapHandle } from "./MapCanvas";
import { Renderer } from "./renderer";

// It reads what is stored in the browser when it loads, which there is none of here.
vi.mock("@/lib/theme", () => ({ cssColor: () => "" }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("says what is missing when the browser has no WebGL2", () => {
  // jsdom has no canvas at all, and React and jsdom both complain about it.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const points = { count: 1, places: new Uint16Array(2), aspect: 1 };
  render(<MapCanvas points={points} codes={new Uint8Array(1)} palette={[]} />);
  expect(screen.getByText(/WebGL 2 is missing or switched off/)).toBeTruthy();
});

/** A drawing that nobody sees, in a window of 800 by 600, and three points from corner to corner. */
function threePoints() {
  const nothing: object = new Proxy(() => nothing, {
    get: (_, key) => (key === "width" ? 10 : key === Symbol.toPrimitive ? () => 0 : nothing),
    set: () => true,
  });
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
  canvas.mockReturnValue(nothing as never);
  for (const name of ["setPoints", "setSets", "setCodes", "setColors", "setPictured", "draw"])
    vi.spyOn(Renderer.prototype, name as "draw").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);

  const media = { matches: true, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.assign(document, { fonts: { ready: Promise.resolve() } });
  const places = Uint16Array.from([0.1, 0.1, 0.5, 0.52, 0.9, 0.9].map((at) => at * 65535));
  return { points: { count: 3, places, aspect: 1 }, codes: new Uint8Array(3), palette: [] };
}

it("marks what Enter opens as soon as the keyboard is on the map", async () => {
  const [hovered, opened] = [vi.fn(), vi.fn()];
  render(<MapCanvas {...threePoints()} onHover={hovered} onPick={opened} />);
  const map = screen.getByRole("application");
  map.matches = (what) => what === ":focus-visible"; // jsdom never says so
  map.focus();
  await waitFor(() => expect(hovered).toHaveBeenLastCalledWith(1, expect.anything()));
  fireEvent.keyDown(map, { key: "Enter", code: "Enter" });
  expect(opened).toHaveBeenCalledWith(1);
});

/** Given somebody who looks at one point, deleting it shows what is left, not an empty place. */
it("shows the whole map when nothing is left where people look", async () => {
  const map = { ...threePoints(), ref: createRef<MapHandle>(), onPick: vi.fn() };
  const { rerender } = render(<MapCanvas {...map} shown={bitsOf(3, [1, 2])} />);
  const middle = () => {
    fireEvent.keyDown(screen.getByRole("application"), { key: "Enter", code: "Enter" });
    return map.onPick.mock.lastCall?.[0];
  };
  act(() => screen.getByRole("application").focus());
  act(() => map.ref.current!.flyTo([2]));
  expect(middle()).toBe(2);
  rerender(<MapCanvas {...map} shown={bitsOf(3, [1])} />);
  await waitFor(() => expect(middle()).toBe(1));
});
