import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import type { Worker } from "../people";
import { NEW_WORKFLOW } from "../workflow";
import { WorkQuestion } from "./WorkQuestion";

vi.mock("@/shell/me", () => ({
  useMe: () => ({ id: "me" }),
  useOrg: () => ({ id: "o" }),
  useCan: () => true,
}));
afterEach(() => void vi.unstubAllGlobals());

const person = (name: string, more: Partial<Worker> = {}): Worker => ({
  user: { id: name, name, email: `${name}@example.com` },
  role: "annotator",
  roleName: "Annotator",
  can: () => true,
  everywhere: false,
  ...more,
});
const LEA = "lea@example.com";

/** Given a colleague, those who are invited over the page are chosen, and count at once. */
it("takes people it invites into the project", async () => {
  const onPeople = vi.fn();
  vi.stubGlobal("fetch", async ({ method, url }: Request) => {
    if (url.endsWith("/auth/status")) return Response.json({ public_url: "http://localhost" });
    return Response.json(
      method === "POST" ? [{ id: "1", email: LEA, link: "http://localhost/i/1" }] : [],
    );
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const step = (people: Worker[], chosen: string[]) => (
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <WorkQuestion
            one="image"
            workflow={NEW_WORKFLOW}
            onChange={() => {}}
            everybody={{ people, isPending: false, error: null }}
            chosen={chosen}
            onPeople={onPeople}
          />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const here = [person("me", { everywhere: true }), person("ada")];
  const { rerender } = render(step(here, []));
  fireEvent.click(screen.getByRole("button", { name: "Invite people" }));
  const dialog = await screen.findByRole("dialog", { name: "Invite people" });
  fireEvent.change(await screen.findByLabelText("Email addresses"), { target: { value: LEA } });
  fireEvent.submit(dialog.querySelector("form") ?? dialog.closest("form")!);
  await screen.findByRole("dialog", { name: "Send this link yourself" });
  expect(onPeople).toHaveBeenCalledWith([LEA]);
  screen.getByText("Opens on this computer only");
  fireEvent.click(screen.getByRole("button", { name: "Done" }));

  const lea = person("lea", { invited: true, user: { id: "1", name: LEA, email: LEA } });
  rerender(step([...here, lea], [LEA]));
  const chip = screen.getByRole("button", { name: new RegExp(`${LEA} ?invited`) });
  expect(chip.getAttribute("aria-pressed")).toBe("true");
  screen.getByText(/2 people can label/);
});

/** Given more people than have room, typing a team finds its people and one button takes them all. */
it("takes everybody of a team into the project", () => {
  const onPeople = vi.fn();
  vi.stubGlobal("fetch", async () => Response.json([]));
  const people = Array.from({ length: 14 }, (_, i) =>
    person(`p${i}`, { team: i < 2 ? "Manila" : "Lisbon" }),
  );
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <WorkQuestion
            one="image"
            workflow={NEW_WORKFLOW}
            onChange={() => {}}
            everybody={{ people, isPending: false, error: null }}
            chosen={["p5@example.com"]}
            onPeople={onPeople}
          />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Find one of 14" }));
  const field = screen.getByRole("combobox", { name: "Name, email or team" });
  fireEvent.change(field, { target: { value: "manila" } });
  fireEvent.click(screen.getByRole("button", { name: "Add all 2" }));
  expect(onPeople).toHaveBeenCalledWith(["p5@example.com", "p0@example.com", "p1@example.com"]);
});
