/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { Job } from "@/shell/Jobs";
import { Result } from "./Result";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null }));
vi.mock("@/shell/project", () => ({ useProject: () => ({ id: "p" }) }));

afterEach(cleanup);

/** Given a later export of a tool that is still used, only what is new counts as imported. */
it("tells what is new in a file from what was here already", () => {
  const show = (result: object) => {
    const job = { id: "j", state: "succeeded", result } as unknown as Job;
    render(<Result job={job} useAs="everybody" origin="Old tool" onAgain={() => {}} />, {
      wrapper: MemoryRouter,
    });
    return screen.getByRole("heading", { level: 2 });
  };
  const file = { answers: 108, people_count: 3, rows: 60, matched_items: 60 };
  const left = "Left 1 answer unchanged: already accepted by a reviewer, for example 0001.jpg";
  const heading = show({ ...file, changed_answers: 28, problems: [left] });
  expect(heading.textContent).toBe("28answers imported");
  screen.getByText("The other 80 in the file were here already, except for what is named below.");
  cleanup();
  const first = show({ ...file, changed_answers: 108 });
  expect(first.textContent).toBe("108answers of 3 people imported for 60 items");
});
