import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OptionList } from "./combobox";

it("keeps what was found for another choice, and the next letters replace what was typed", () => {
  const options = ["Bea Lopes, Manila", "Carla Reyes, Manila", "Dan Hill, Lisbon"].map((text) => ({
    value: text,
    text,
  }));
  render(<OptionList options={options} onPick={() => {}} chosen={new Set()} stays />);
  const field = screen.getByRole<HTMLInputElement>("combobox");
  fireEvent.change(field, { target: { value: "manila" } });
  field.blur();
  fireEvent.click(screen.getByRole("option", { name: "Bea Lopes, Manila" }));
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(document.activeElement).toBe(field);
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, "manila".length]);
});

it("adds what was typed with Enter unless a name begins with it", () => {
  const onPick = vi.fn();
  const onCreate = vi.fn();
  const options = ["Baseball field", "Forest"].map((text) => ({ value: text, text }));
  render(<OptionList options={options} onPick={onPick} onCreate={onCreate} prefersNew />);
  const field = screen.getByRole("combobox");
  const enter = (value: string) => {
    fireEvent.change(field, { target: { value } });
    fireEvent.keyDown(field, { key: "Enter" });
  };

  enter("field");
  expect(onCreate).toHaveBeenLastCalledWith("field");
  expect(onPick).not.toHaveBeenCalled();

  enter("for");
  expect(onPick).toHaveBeenLastCalledWith("Forest");

  fireEvent.change(field, { target: { value: "field" } });
  fireEvent.click(screen.getByRole("option", { name: "Baseball field" }));
  expect(onPick).toHaveBeenLastCalledWith("Baseball field");
  expect(onCreate).toHaveBeenCalledTimes(1);
});
