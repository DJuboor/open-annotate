import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { bitsOf } from "@/map/bits";
import { TooltipProvider } from "@/ui";
import { Chosen } from "./Chosen";
import { NOTHING } from "./slices";
import type { MapState } from "./state";

vi.mock("@/shell/me", () => ({}));
vi.mock("@/lib/theme", () => ({ useIsDark: () => false }));
vi.mock("./Photos", () => ({ Photos: () => null }));
vi.mock("./data", () => ({ useKnown: () => {} }));

/** Given pictures of which some have a tag, nobody reads that all of them have it. */
it("says how many of the chosen ones have a tag", () => {
  const show = (...codes: number[]) => {
    const layer = {
      by: "tag",
      codes: Uint8Array.from(codes),
      also: [null],
      values: [{ name: "beach" }],
    };
    const items = { need: () => {} };
    const scope = { modality: "image" };
    const map = {
      scope,
      items,
      layer,
      area: bitsOf(codes.length, codes.keys()),
    } as unknown as MapState;
    const { container, unmount } = render(
      <TooltipProvider>
        <Chosen map={map} say={(n) => `${n} images`} onPhotos={() => {}} />
      </TooltipProvider>,
    );
    const said = container.textContent;
    unmount();
    return said;
  };
  expect(show(0, NOTHING, NOTHING)).toContain("1 of 3 are beach");
  expect(show(0, 0)).toContain("All are beach");
});
