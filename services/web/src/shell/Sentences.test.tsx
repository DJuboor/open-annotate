import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { ReadAs, sentenceModelOf } from "./Sentences";

const able = vi.hoisted(() => ({ toConnect: true }));
vi.mock("./me", () => ({ useCan: () => able.toConnect }));

const server = (sentences: string | null, kind = "http") =>
  ({
    kind,
    capabilities: [{ task: "detect", modalities: ["image"], sentences }],
  }) as Schemas["ModelOut"];

it("says of a sentence whether any model reads it, and nothing of names", () => {
  const said = (words: string, models: Schemas["ModelOut"][]) =>
    render(<ReadAs words={["Person", words]} by={sentenceModelOf(models)} />).container.textContent;
  const sentence = "the person holding an umbrella";
  expect(said(sentence, [server(null), server("falcon-perception")])).toBe(
    "Read as a sentence by Falcon Perception",
  );
  expect(said(sentence, [server(null)])).toMatch(/^This detector looks for the words.*--phrases/);
  able.toConnect = false; // somebody who only labels is not told to start a program
  expect(said(sentence, [server(null)])).toMatch(/^This detector.*for the sentence\. $/);
  expect(said("traffic light", [server("falcon-perception")])).toBe("");
  // Nobody is told to add a model where no such server is connected.
  expect(said(sentence, [server(null, "finder")])).toBe("");
});
