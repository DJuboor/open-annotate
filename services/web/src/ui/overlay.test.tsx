import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Dialog, Menu, TooltipProvider } from "./overlay";

const wait = () => act(() => new Promise((done) => setTimeout(done, 20)));

/** Opens a menu with the keyboard and presses a key in it. Returns the button that opens it. */
async function press(key: string, items: Parameters<typeof Menu>[0]["items"]) {
  const opener = screen.getByRole("button", { name: "More" });
  opener.focus();
  fireEvent.keyDown(opener, { key: "Enter" });
  await wait();
  expect(screen.getAllByRole("menuitem")).toHaveLength(items.length);
  fireEvent.keyDown(document.activeElement!, { key, code: `Digit${key}` });
  await wait();
  expect(screen.queryByRole("menu")).toBeNull();
  return opener;
}

/** Given a menu that prints a key beside an entry, pressing the key chooses the entry. */
it("chooses an entry of an open menu with its key", async () => {
  const chosen = vi.fn();
  const items = [
    { label: "Speaker 1", keys: "1", onSelect: () => chosen(1) },
    { label: "Speaker 2", keys: "2", onSelect: () => chosen(2) },
  ];
  render(<Menu trigger={<button type="button">More</button>} items={items} />);
  await press("2", items);
  expect(chosen.mock.calls).toEqual([[2]]);
});

/** Given a menu in an editor, no button has the focus after Escape. On other pages its own has. */
it("leaves the keys to the work when a menu closes", async () => {
  const items = [{ label: "History" }];
  const menu = <Menu trigger={<button type="button">More</button>} items={items} />;
  const { rerender } = render(<div data-work="">{menu}</div>);
  await press("Escape", items);
  expect(document.activeElement).toBe(document.body);
  rerender(<div>{menu}</div>);
  expect(document.activeElement).toBe(document.body);
  const opener = await press("Escape", items);
  expect(document.activeElement).toBe(opener);
});

/** Given a dialog without a field, the part that scrolls has the focus, and so the arrow keys. */
it("puts the focus on what scrolls in a dialog", async () => {
  render(
    <TooltipProvider>
      <Dialog open onOpenChange={() => {}} title="Keyboard shortcuts">
        <p>A long list</p>
      </Dialog>
    </TooltipProvider>,
  );
  await wait();
  expect(document.activeElement).toBe(screen.getByText("A long list").parentElement);
});
