import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { expect, it, vi } from "vitest";
import { useAddress } from "@/lib/address";
import { FilterBar, TooltipProvider } from "@/ui";
import { metadataFilters } from "./Filters";

vi.mock("@/shell/me", () => ({}));

/** Given somebody who types both limits of a number, setting the first leaves the second alone. */
it("keeps both limits of a number that are typed one after the other", () => {
  const camera = { name: "camera", low: 1, high: 48, histogram: [5, 5] };
  let address = "";
  function Page() {
    address = decodeURIComponent(useLocation().search);
    const filters = metadataFilters({ metadata: [], numbers: [camera] } as never, useAddress());
    return <FilterBar filters={filters} />;
  }
  render(
    <TooltipProvider>
      <MemoryRouter>
        <Page />
      </MemoryRouter>
    </TooltipProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
  fireEvent.click(screen.getByRole("option", { name: "camera" }));
  const fields = () => ["Lowest", "Highest"].map((name) => screen.getByLabelText(name));
  const [lowest, highest] = fields();
  act(() => lowest!.focus());
  fireEvent.change(lowest!, { target: { value: "7" } });
  act(() => highest!.focus());
  expect(address).toBe('?range=["camera",7,null]');
  expect(document.activeElement).toBe(highest);
  fireEvent.change(highest!, { target: { value: "7" } });
  fireEvent.keyDown(highest!, { key: "Enter" });
  expect(address).toBe('?range=["camera",7,7]');
  // Fast enough that the page is not drawn in between.
  act(() => {
    for (const [index, field] of fields().entries()) {
      field.focus();
      fireEvent.change(field, { target: { value: ["3", "9"][index] } });
      field.blur();
    }
  });
  expect(address).toBe('?range=["camera",3,9]');
});
