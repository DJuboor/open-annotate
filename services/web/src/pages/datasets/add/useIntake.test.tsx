import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { putDown } from "@/pages/projects/import/carry";
import type { FoundFile } from "@/ui";
import { intake } from "./intake";
import { useBeginning, useIntake } from "./useIntake";

const may = vi.hoisted(() => ({ all: true }));
vi.mock("@/shell/me", () => ({ useOrg: () => ({ id: "o" }), useCan: () => may.all }));
vi.mock("./intake", () => ({ intake: vi.fn(async () => ({ datasetId: "d" })) }));
beforeEach(() => void vi.mocked(intake).mockClear());

const file = (path: string, text = "x") => ({ path, file: new File([text], path) });
const files = [file("a/1.jpg"), file("a/1.txt", "0 0.5 0.5 1 1")];
const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter>;

/** Drops files on a page and returns where that leads. */
async function drop(dropped: FoundFile[]): Promise<string> {
  const hook = () => ({ ...useBeginning(), ...useLocation() });
  const { result } = renderHook(hook, { wrapper });
  await act(() => result.current.take(dropped));
  return result.current.pathname + result.current.search;
}

it("goes on with pictures and their labels where both come in, and makes nothing before", async () => {
  may.all = true;
  expect(await drop(files)).toBe("/projects/import?from=folder");
  expect(putDown()).toEqual(files);
  expect(intake).not.toHaveBeenCalled();
  expect(await drop(files.slice(0, 1))).toBe("/projects/new?dataset=d");
});

/** Given photos with a class for each in a table, which a dataset can hold as tags. */
it("makes a project of files and their answers, unless somebody wants a dataset", async () => {
  may.all = true;
  const answered = [file("1.jpg"), file("train.csv", "id,label\n1,cat\n")];
  expect(await drop(answered)).toBe("/projects/import?from=folder");
  const [onDataset, onLabeled] = [vi.fn(), vi.fn()];
  const { result } = renderHook(() => useIntake(onDataset, vi.fn(), onLabeled), { wrapper });
  await act(() => result.current.take(answered));
  expect(onDataset).toHaveBeenCalledWith("d");
  await act(() => result.current.take(files));
  expect(onLabeled).toHaveBeenCalledTimes(1);
  await act(() => result.current.take(files, true));
  expect(onLabeled).toHaveBeenCalledTimes(1);
});

it("leaves labels out for people who cannot bring in projects", async () => {
  may.all = false;
  expect(await drop(files)).toBe("/projects/new?dataset=d");
  expect(intake).toHaveBeenCalledWith("o", [files[0]], [files[1]]);
});
