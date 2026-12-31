import { afterEach, expect, it } from "vitest";
import { queries } from "@/api/client";
import { knownOf } from "./known";

afterEach(() => queries.clear());

it("knows the name and the picture of a task from the lists that are loaded", () => {
  const lists = "/projects/{project_id}/tasks/query";
  queries.setQueryData(
    ["get", "/me/tasks"],
    [{ task_id: "held", item_key: "a.jpg", project_name: "Cars", thumb_url: "/a" }],
  );
  queries.setQueryData(["post", lists], {
    pages: [{ items: [{ id: "listed", item_key: "b.txt", preview: "First words" }] }],
  });
  expect(knownOf("held")).toMatchObject({ name: "a.jpg", project: "Cars", thumb_url: "/a" });
  expect(knownOf("listed")).toMatchObject({ name: "b.txt", preview: "First words" });
  expect(knownOf("other")).toEqual({});
});
