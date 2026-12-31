import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import { FilterButton } from "./filters";

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

it("finds a value or another word for a filter among the filters", () => {
  const onPick = vi.fn();
  const options = [
    { value: "dog", text: "Dog" },
    { value: "cat", text: "Cat" },
  ];
  const filters = [
    { id: "state", name: "State", value: null, onClear: vi.fn(), edit: () => "A form" },
    {
      id: "class",
      name: "Has a label",
      also: "class, object",
      value: null,
      onClear: vi.fn(),
      choices: { options, chosen: [], onPick },
    },
  ];
  render(<FilterButton filters={filters} />);
  const shown = () => screen.queryAllByRole("option").map((o) => o.textContent);
  const type = (value: string) => {
    fireEvent.change(screen.getByRole("combobox"), { target: { value } });
    return shown();
  };

  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
  expect(shown()).toEqual(["State", "Has a label"]);
  expect(type("class")).toEqual(["Has a label"]);
  expect(type("dog")).toEqual(["DogHas a label"]);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  expect(onPick).toHaveBeenCalledWith("dog");
  expect(screen.queryByRole("combobox")).toBeNull();
});
