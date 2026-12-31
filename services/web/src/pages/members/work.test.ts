import { expect, test } from "vitest";
import { openWhereLess } from "./work";

const roles: Parameters<typeof openWhereLess>[2] = [
  { key: "manager", permissions: ["projects.all", "task.annotate", "task.review"] },
  { key: "reviewer", permissions: ["task.annotate", "task.review"] },
  { key: "annotator", permissions: ["task.annotate"] },
  { key: "viewer", permissions: ["projects.all"] },
];
const project = (open_tasks: number, role: string | null = null) => ({
  id: String(open_tasks),
  name: "Signs",
  open_tasks,
  role,
});

test("only work that the new role does not allow is counted", () => {
  const rahul = { role: "annotator", open_tasks: 7, projects: [project(5), project(2)] };
  expect(openWhereLess(rahul, "viewer", roles)).toBe(7);
  expect(openWhereLess(rahul, "reviewer", roles)).toBe(0);
  expect(openWhereLess(rahul, "manager", roles)).toBe(0);
});

test("a role for one project stays, unless the new one opens every project", () => {
  const lea = {
    role: "reviewer",
    open_tasks: 7,
    projects: [project(5), project(2, "reviewer")],
  };
  expect(openWhereLess(lea, "annotator", roles)).toBe(5);
  expect(openWhereLess(lea, "viewer", roles)).toBe(7);
});

test("somebody who saw every project keeps only those they were added to", () => {
  const max = { role: "manager", open_tasks: 9, projects: [project(4)] };
  expect(openWhereLess(max, "reviewer", roles)).toBe(5);
  expect(openWhereLess(max, "annotator", roles)).toBe(9);
});
