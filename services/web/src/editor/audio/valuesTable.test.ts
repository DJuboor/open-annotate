import { expect, it } from "vitest";
import type { ObjectClass } from "../types";
import { Layers } from "./layers";
import type { Segment } from "./segments";
import { tableOf } from "./valuesTable";

it("writes a line for each word, with its sentence, its gloss and what was measured", async () => {
  const layers = new Layers([
    { id: "sentence", name: "Sentence", kinds: ["segment"] },
    ...[{ id: "word", name: "Word", kinds: ["segment"], within: "sentence", attributes: [{ id: "gloss", name: "Gloss", type: "text" }] }], // biome-ignore format: short
  ] as unknown as ObjectClass[]);
  const at = (class_id: string, start: number, end: number, text: string, attributes = {}) =>
    ({ id: text, start, end, text, label: { class_id, attributes } }) as unknown as Segment;
  const segments = [
    at("sentence", 0, 1000, "go, now"),
    at("word", 0, 400, "go", { gloss: "leave" }),
    at("word", 500, 1000, "now"),
  ];
  const curves = {
    over: async ({ start }: { start: number }) =>
      start ? { pitch: null, formants: [], loudness: 40 } : { pitch: 120.04, formants: [500.4, 1500], loudness: 62 }, // biome-ignore format: short
  };
  expect((await tableOf({ layers, segments, curves }, "word", "a.wav")).split("\n")).toEqual([
    "recording,start_s,end_s,length_ms,text,gloss,sentence,mean_pitch_hz,f1_hz,f2_hz,f3_hz,loudness_db",
    'a.wav,0.000,0.400,400,go,leave,"go, now",120.0,500,1500,,62.0',
    'a.wav,0.500,1.000,500,now,,"go, now",,,,,40.0',
    "",
  ]);
});
