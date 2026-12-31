import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui";
import { OptionList } from "./fields";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }) }));

/** Given a list that ends with Enter, the empty row goes when the focus leaves the list. */
it("drops options without a name, but not while somebody is in the list", () => {
  function Form() {
    const [options, setOptions] = useState([
      { id: "old", name: "" },
      { id: "sun", name: "Sun" },
    ]);
    return (
      <TooltipProvider>
        <OptionList
          label="Answer"
          options={options}
          published={new Set(["old"])}
          onChange={(next) => setOptions(next)}
        />
        <button type="button">Elsewhere</button>
      </TooltipProvider>
    );
  }
  render(<Form />);
  const rows = () => screen.getAllByRole<HTMLInputElement>("textbox");
  rows()[1]!.focus();
  fireEvent.keyDown(rows()[1]!, { key: "Enter" });
  expect(rows()).toHaveLength(3);
  expect(document.activeElement).toBe(rows()[2]);
  const inThisWindow = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  fireEvent.blur(rows()[2]!); // they look something up in another window
  expect(rows()).toHaveLength(3);
  inThisWindow.mockReturnValue(true);
  act(() => screen.getByText("Elsewhere").focus());
  // What is published keeps its row, because labels can have it.
  expect(rows().map((r) => r.value)).toEqual(["", "Sun"]);
});
