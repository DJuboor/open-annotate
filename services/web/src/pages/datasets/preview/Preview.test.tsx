import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { Preview } from "./Preview";

it("shows what a conversation will be about that nobody has begun", () => {
  const chat = (topic: string) => (
    <Preview
      item={{
        key: "1",
        modality: "chat",
        content: { topic },
        url: null,
        width: null,
        height: null,
      }}
    />
  );
  const { rerender } = render(chat("Cancel a hotel"));
  expect(screen.getByRole("heading").textContent).toBe("Cancel a hotel");
  rerender(chat(""));
  expect(screen.getByRole("heading").textContent).toBe("A free conversation");
});
