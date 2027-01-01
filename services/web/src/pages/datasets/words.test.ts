import { expect, test } from "vitest";
import type { Schemas } from "@/api/client";
import { quoted, tasksOn } from "./words";

test("the work that goes with some items is more than their final labels", () => {
  const usage = (tasks: number, labels: number) =>
    ({ tasks, labels, projects: [{ name: "Aerial photos" }] }) as Schemas["SelectionUsage"];
  expect(tasksOn(usage(1050, 927))).toBe(
    "1,050 tasks in Aerial photos with 927 final labels and everything else people did on them",
  );
  expect(tasksOn(usage(1, 0))).toBe("1 task in Aerial photos with everything people did on it");
});

test("what somebody says is quoted, and ends between words where the server has cut it", () => {
  expect(quoted("Then he rang the bell.")).toBe("“Then he rang the bell.”");
  const cut = `${"word ".repeat(55)}sudden`; // the 280 letters that come at most
  expect(quoted(cut.slice(0, 280).padEnd(280, "x"))).toBe(`“${"word ".repeat(55).trim()} …”`);
});
