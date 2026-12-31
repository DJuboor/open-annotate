import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useReadingKeys } from "./reading";

afterEach(cleanup);

/** Given a text that is longer than the window, Space reads on, except on a button. */
it("scrolls by most of what is in sight", () => {
  const scrollBy = vi.fn();
  function Page() {
    const page = useRef<HTMLDivElement>(null);
    useReadingKeys(() => page.current && Object.assign(page.current, { scrollBy }));
    return (
      <div ref={page}>
        <button type="button">Submit</button>
      </div>
    );
  }
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(1000);
  render(<Page />);
  fireEvent.keyDown(document.body, { key: " " });
  fireEvent.keyDown(document.body, { key: " ", shiftKey: true });
  fireEvent.keyDown(screen.getByRole("button"), { key: " " });
  expect(scrollBy.mock.calls.map(([to]) => to.top)).toEqual([850, -850]);
});
