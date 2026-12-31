import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { ValueField } from "./fields";

it("shows a number between two ends as a slider that stands nowhere until somebody chooses", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const change = vi.fn();
  const field = { id: "humor", type: "number", min: 0, max: 1 } as const;
  const page = render(
    <ValueField aria-label="Humor" field={field} value={null} onChange={change} />,
  );
  const slider = page.getByRole("slider", { name: "Humor" });
  expect(slider.getAttribute("aria-valuetext")).toBe("Nothing chosen");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(change).toHaveBeenLastCalledWith(0);

  page.rerender(<ValueField aria-label="Humor" field={field} value={0.5} onChange={change} />);
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(change).toHaveBeenLastCalledWith(0.55);
  // What is between the steps is typed.
  const box = page.getByRole("spinbutton", { name: "Humor, 0 to 1" });
  fireEvent.change(box, { target: { value: "0.73" } });
  expect(change).toHaveBeenLastCalledWith(0.73);
  vi.unstubAllGlobals();
});

it("keeps no space or line break at the end of a text, and no line break in an attribute", () => {
  const kept: string[] = [];
  function Field({ oneLine }: { oneLine?: boolean }) {
    const [value, setValue] = useState("");
    const keep = (text: unknown) => {
      kept.push(text as string);
      setValue(text as string);
    };
    return (
      <ValueField
        field={{ id: "a", type: "text" }}
        oneLine={oneLine}
        value={value}
        onChange={keep}
      />
    );
  }
  const page = render(<Field oneLine />);
  const type = (value: string) =>
    fireEvent.change(page.getByRole("textbox"), { target: { value } });
  type("car");
  type("car ");
  expect((page.getByRole("textbox") as HTMLTextAreaElement).value).toBe("car ");
  type("car \n behind\n");
  expect(kept).toEqual(["car", "car behind"]);
  page.getByRole("textbox").focus();
  expect(fireEvent.keyDown(page.getByRole("textbox"), { key: "Enter" })).toBe(false);
  expect(document.activeElement).toBe(document.body);
  page.rerender(<Field key="long" />);
  type("one\ntwo\n");
  expect(kept.at(-1)).toBe("one\ntwo");
  expect(fireEvent.keyDown(page.getByRole("textbox"), { key: "Enter" })).toBe(true);
});

/** A question becomes the current one in the middle of a click, before the click reaches its button. */
it("keeps what lies under the pointer when the keys come to its question", () => {
  const field = { id: "right", type: "boolean" } as const;
  const page = render(
    <ValueField field={field} value={null} numbered={false} onChange={vi.fn()} />,
  );
  const word = page.getByText("Yes");
  page.rerender(<ValueField field={field} value={null} numbered onChange={vi.fn()} />);
  expect(page.getByText("Yes")).toBe(word);
});
