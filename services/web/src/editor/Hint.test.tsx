import { act, render } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { Hint } from "./Hint";

const seen = (container: HTMLElement) => container.querySelector("[data-hint]")?.textContent;

test("a hint that somebody followed or read does not come back", () => {
  vi.useFakeTimers();
  const { container, rerender } = render(
    <Hint text="Drag a box" busy={false} touch={false} once />,
  );
  expect(seen(container)).toBe("Drag a box");
  rerender(<Hint text="Click the opposite corner" busy touch={false} once />);
  expect(seen(container), "it says how to get out").toBe("Click the opposite corner");
  rerender(<Hint text="Drag a box" busy={false} touch={false} once />);
  expect(seen(container), "they just did it").toBeUndefined();

  rerender(<Hint text="Click a label" busy={false} touch={false} once />);
  expect(seen(container)).toBe("Click a label");
  act(() => vi.advanceTimersByTime(6000));
  expect(seen(container), "it was there long enough").toBeUndefined();

  const next = render(<Hint text="Click a label" busy={false} touch={false} once />);
  expect(seen(next.container), "also not with the next item").toBeUndefined();

  rerender(<Hint text="Too few points" busy={false} touch={false} />);
  act(() => vi.advanceTimersByTime(6000));
  rerender(<Hint text="Drag a box" busy={false} touch={false} once />);
  rerender(<Hint text="Too few points" busy={false} touch={false} />);
  expect(seen(container), "what went wrong is said every time").toBe("Too few points");
  vi.useRealTimers();
});
