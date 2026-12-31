import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import type { Schemas } from "@/api/client";
import { SchemaPicture } from "./SchemaPicture";

/** What stands on things in the picture of a video schema, all its text, and which picture it is. */
function shown(classes: [name: string, kind: Schemas["Kind"]][]) {
  const made = classes.map(([name, kind]) => ({ id: name, name, color: "#2563eb", kinds: [kind] }));
  const schema = { classes: made } as Schemas["LabelSchema"];
  const { container } = render(<SchemaPicture schema={schema} modality="video" photo="/own.jpg" />);
  return {
    marked: [...container.querySelectorAll("svg text")].map((e) => e.textContent),
    text: container.textContent,
    isOwn: container.querySelector("img")!.getAttribute("src") === "/own.jpg",
  };
}

it("gives a thing the class that is called like it, not one that only mentions it", () => {
  const found = shown([
    ["Person on vehicle", "bbox"],
    ["Car", "bbox"],
    ["Pedestrian", "bbox"],
  ]);
  expect(found).toMatchObject({ marked: ["Car", "Pedestrian"], isOwn: false });
});

it("shows their own data with the names next to it when nothing in our picture fits", () => {
  expect(shown([["Zebra", "bbox"]])).toEqual({ marked: [], text: "Zebra", isOwn: true });
  const activity = shown([["Exit vehicle", "segment"]]);
  expect(activity).toEqual({ marked: [], text: "Exit vehicle", isOwn: true });
});
