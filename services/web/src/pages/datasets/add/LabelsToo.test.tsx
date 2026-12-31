import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { queries } from "@/api/client";
import { sentAs } from "@/api/storage";
import { pack } from "@/pages/projects/import/pack";
import { send } from "@/pages/projects/import/send";
import type { Dataset } from "../words";
import { useArrivals } from "./intake";
import { LabelsToo } from "./LabelsToo";

const moveIn = vi.fn();
vi.mock("./useIntake", () => ({ useMoveIn: () => moveIn }));

afterEach(() => {
  queries.clear();
  vi.unstubAllGlobals();
});

const file = (path: string, text = "x") => ({ path, file: new File([text], path) });
const exported = async () => {
  const labels = file("annotations.xml", "<annotations><version>1.1</version></annotations>");
  const blob = await pack([labels, file("images/a.jpg")]);
  return { path: "task.zip", file: new File([blob], "task.zip") };
};
const Address = () => {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
};
const show = (
  projects: { id: string; name: string }[],
  zip: Awaited<ReturnType<typeof exported>>,
) => {
  vi.stubGlobal("fetch", async () => Response.json({ projects }));
  const dataset = { id: "d1", modalities: { image: 1 } } as unknown as Dataset;
  render(
    <QueryClientProvider client={queries}>
      <LabelsToo dataset={dataset} file={zip} />
      <Address />
    </QueryClientProvider>,
    { wrapper: MemoryRouter },
  );
};

test("an archive with labels goes on into the project that uses the dataset", async () => {
  // Given a dataset that a project uses, that project opens to add the items, and knows the file.
  const zip = await exported();
  show([{ id: "p1", name: "Gate" }], zip);
  fireEvent.click(await screen.findByText("Bring them into Gate"));
  expect(screen.getByRole("status").textContent).toBe("/projects/p1?add=d1");
  expect(useArrivals.getState().arrivals.at(-1)).toMatchObject({ datasetId: "d1", labels: [zip] });
});

test("without a project the same archive makes one", async () => {
  const zip = await exported();
  show([], zip);
  fireEvent.click(await screen.findByText(/^Make a project/));
  expect(moveIn).toHaveBeenCalledWith([zip]);
});

test("a file that was sent for its pictures is not sent again for its labels", async () => {
  const asked = vi.fn();
  vi.stubGlobal("fetch", asked);
  const zip = await exported();
  sentAs.set(zip.file, "upload://o1/d1/task.zip");
  expect(await send("o1", zip.path, zip.file)).toBe("upload://o1/d1/task.zip");
  expect(asked).not.toHaveBeenCalled();
});
