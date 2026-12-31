import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { type SchemaChoice, SchemaQuestion } from "./SchemaQuestion";

vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => true }));
afterEach(() => void vi.unstubAllGlobals());

/** Given nothing to begin with, classes for the data and questions are added on the spot. */
it("begins with nothing and takes classes and questions", () => {
  vi.stubGlobal("fetch", async () => Response.json([]));
  let now: SchemaChoice = { kind: "empty", schema: {} };
  function Form() {
    const [choice, setChoice] = useState(now);
    now = choice;
    return (
      <SchemaQuestion
        modality="audio"
        choice={choice}
        onChange={setChoice}
        designFirst={false}
        onDesignFirst={() => {}}
      />
    );
  }
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <Form />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const classes = screen.getByRole("textbox", { name: "Add classes" });
  fireEvent.change(classes, { target: { value: "Cough, Sneeze" } });
  fireEvent.keyDown(classes, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Add a question" }));
  fireEvent.change(screen.getByLabelText("Question"), { target: { value: "Clear?" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(now).toMatchObject({
    schema: {
      classes: [
        { name: "Cough", kinds: ["segment"] },
        { name: "Sneeze", kinds: ["segment"] },
      ],
      questions: [{ title: "Clear?", type: "boolean" }],
    },
  });
});
