import { expect, it } from "vitest";
import type { ObjectClass } from "../types";
import { cutOf, Layers, together } from "./layers";
import type { Segment } from "./segments";
import { partsIn } from "./words";

const of = (id: string, within?: string) => ({ id, name: id, kinds: ["segment"], within }) as ObjectClass; // biome-ignore format: short
const at = (class_id: string, start: number, end: number) =>
  ({ id: `${class_id}${start}`, start, end, text: "", label: { class_id } }) as Segment;

const layers = new Layers([of("sound", "word"), of("ann"), of("word", "ann"), of("bo")]);
const given = [
  at("ann", 0, 1000),
  at("bo", 500, 1000),
  at("sound", 0, 200),
  at("sound", 200, 500),
  at("sound", 500, 700),
  at("word", 0, 500),
  at("word", 500, 900),
  at("word", 900, 1100),
];

it("puts classes below those that they lie in, and finds what lies in nothing", () => {
  expect(layers.order.map((c) => c.id)).toEqual(["ann", "word", "sound", "bo"]);
  const places = layers.places(given);
  expect(places.allBelow(given[0]!).map((s) => s.id)).toEqual([
    ...["word0", "sound0", "sound200", "word500", "sound500"],
  ]);
  expect(places.outside.map((s) => s.id)).toEqual(["word900"]);
});

it("moves edges that meet together, but not those of somebody else, and never makes one empty", () => {
  const word = given[5]!;
  const changed = together(layers, given, word, { start: 0, end: 450 });
  expect(Object.fromEntries(changed)).toEqual({
    sound200: { start: 200, end: 450 },
    sound500: { start: 450, end: 700 },
    word0: { start: 0, end: 450 },
    word500: { start: 450, end: 900 },
  });
  const far = together(layers, given, word, { start: 0, end: 100 });
  expect(far.get("sound200")).toEqual({ start: 200, end: 201 });
  expect([...together(layers, given, word, { start: 0, end: 450 }, true).keys()]).toEqual([
    "word0",
  ]);
});

it("takes what lies in a sentence along when it moves", () => {
  const changed = together(layers, given, given[6]!, { start: 510, end: 910 });
  expect(Object.fromEntries(changed)).toEqual({
    sound500: { start: 510, end: 710 },
    word500: { start: 510, end: 910 },
  });
});

it("divides a layer as it was divided before, and by what lies below it where nothing is yet", () => {
  const tiers = new Layers([of("ref"), of("line", "ref"), of("word", "line"), of("morph", "word")]);
  const says = (text: string, class_id: string, start: number, end: number) => ({
    ...at(class_id, start, end),
    text,
  });
  const ways = (segments: Segment[]) =>
    tiers.order.map((c) => cutOf(tiers, segments, tiers.places(segments), c.id));
  expect(ways([])).toEqual(["whole", "words", "sounds", "whole"]);
  const done = [
    ...[says("M.1", "ref", 0, 90), says("anja wui-ri", "line", 0, 90)],
    ...[says("anja", "word", 0, 30), says("wui-ri", "word", 30, 90)],
    ...[says("anja", "morph", 0, 30), says("wui", "morph", 30, 60), says("-ri", "morph", 60, 90)],
  ];
  expect(ways(done)).toEqual(["whole", "words", "parts", "whole"]);
  expect(partsIn("wui-ri=la")).toEqual(["wui", "-ri", "=la"]);
});
