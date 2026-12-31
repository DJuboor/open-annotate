import { expect, it } from "vitest";
import { classLists } from "./labels";

const make = (options: string[], more = {}) =>
  ({
    classes: ["car", "traffic_light"].map((id) => ({
      id,
      name: id,
      color: "#000",
      kinds: ["bbox"],
    })),
    questions: [
      {
        id: "absent",
        title: "Not here",
        type: "multiselect",
        options: options.map((name, i) => ({ id: `o${i}`, name })),
        ...more,
      },
    ],
  }) as unknown as Parameters<typeof classLists>[0];

it("takes a question for a list of classes only when every option is one", () => {
  const { absent } = classLists(make(["Car", "traffic_light"]));
  expect(absent?.optionOf.get("traffic_light")).toBe("o1");
  expect(classLists(make(["Car", "Something else"]))).toEqual({});
  expect(classLists(make(["Car"], { type: "select" }))).toEqual({});
});
