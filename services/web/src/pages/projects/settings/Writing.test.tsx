import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui";
import { Writing } from "./Writing";

vi.mock("@/shell/project", () => ({ useProject: () => ({ id: "p" }) }));
afterEach(() => void vi.unstubAllGlobals());

/** Given a text file, what is in it stands where the cursor is, in paragraphs of its own. */
it("puts a dropped text file into the instructions", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const put = vi.fn();
  document.execCommand = (_, __, text) => !put(text); // jsdom has none
  function Form() {
    const [text, setText] = useState("Before. After.");
    return (
      <TooltipProvider>
        <Writing value={text} onChange={setText} />
      </TooltipProvider>
    );
  }
  render(<Form />);
  const area = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Instructions" });
  area.focus();
  area.setSelectionRange(7, 7);
  const file = new File(["# Boxes\r\n\r\nTight.\n"], "guide.md");
  const entry = {
    isFile: true,
    name: file.name,
    fullPath: `/${file.name}`,
    file: (done: (file: File) => void) => done(file),
  };
  const dataTransfer = {
    types: ["Files"],
    items: [{ webkitGetAsEntry: () => entry }],
  };
  fireEvent.drop(area, { dataTransfer });
  await vi.waitFor(() => expect(put).toHaveBeenCalledWith("\n\n# Boxes\n\nTight.\n\n"));
});
