/// <reference lib="webworker" />
/**
 * Runs models away from the page. No picture leaves the computer. EdgeTAM, a small Segment Anything
 * model, finds the outline of what somebody points at: reading a picture takes a moment and happens
 * once, after that each click or box is quick. Grounding DINO finds everything that looks like an
 * example. It is large, so it is only fetched when somebody wants that.
 */
import type { InferenceSession, Tensor } from "onnxruntime-web";
import gpuCode from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import gpuBinary from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmCode from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import wasmBinary from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { hasGpu } from "@/lib/gpu";
import type { Payloads } from "../../../types";
import { outlineRings, toBox } from "../../convert";
import type { Bounds } from "../../geometry";
import { maskOf, outlineOf } from "../../mask";
import {
  agrees,
  closeSides,
  fill,
  fillHoles,
  isCutOff,
  likeness,
  type Prompt,
  rank,
  reachOf,
  SIDE,
  withoutSpecks,
} from "./logits";
import { type Likeness, type Rated, rate, sentence, tokenizer, withLooks } from "./search";

export interface ModelFiles {
  /** The address of each file by name. */
  files: Record<string, string>;
  config: {
    encoder: [graph: string, weights: string];
    decoder: [graph: string, weights: string];
    image_size: number;
    mean: number[];
    std: number[];
  };
}

export interface FinderFiles {
  files: Record<string, string>;
  config: {
    model: string;
    vocabulary: string;
    /** The value in the model that says how it sees each place. */
    looks: string;
    image_size: number;
    mean: number[];
    std: number[];
  };
}

/** Looks for things in a part of the picture that is kept, or in these pixels of it. */
export interface Search {
  part: Bounds;
  pixels?: ImageBitmap | undefined;
  name: string;
  examples: Bounds[];
  /** What the examples look like, when they are in another part. */
  like: Likeness | null;
}

/** Wants what is in each box, seen from a part of the picture that is kept, or these pixels. */
export interface Outline {
  part: Bounds;
  pixels?: ImageBitmap | undefined;
  boxes: Bounds[];
  size: [width: number, height: number];
  kind: "mask" | "polygon" | "bbox";
}

export interface Question extends Prompt {
  /** The picture, and the part of it that is looked at. */
  key: string;
  region: Bounds;
  size: [width: number, height: number];
  kind: "mask" | "polygon" | "bbox";
  /** Which guess: 0 is the most likely one. "closer" is what was found last, seen from close up. */
  guess: number | "closer";
}

export type Found = {
  /** What a click has to be in to belong to the same thing. */
  reach: Uint8Array | null;
  region: Bounds;
  guesses: number;
  isCutOff: boolean;
  /** It has everything somebody clicked, and nothing they took away. */
  agrees: boolean;
} & Form;

/** What the page can ask for. */
export interface Calls {
  load(model: ModelFiles): "webgpu" | "wasm";
  /** Keeps a picture at its full size, to look at parts of it. */
  hold(picture: ImageBitmap): void;
  /** Looks at a picture, or at a part of the one that is kept. */
  read(picture: { key: string } & ({ pixels: ImageBitmap } | { region: Bounds })): void;
  forget(key: string): void;
  find(question: Question): Found | null;
  /** Gets the model that finds things. Until it is there, everything else goes on. */
  learn(model: FinderFiles): void;
  search(search: Search): { found: Rated[]; like: Likeness | null };
  outline(wanted: Outline): (Form | null)[];
}
export type Form =
  | { kind: "mask"; data: Payloads["mask"]; outline: Float32Array[] }
  | { kind: "polygon"; data: Payloads["polygon"] }
  | { kind: "bbox"; data: Payloads["bbox"] };
export type Request = {
  [K in keyof Calls]: { id: number; call: K; input: Parameters<Calls[K]>[0] };
}[keyof Calls];
export type Answer =
  | { id: number; result: unknown }
  | { id: number; error: string }
  /** How much of which model was downloaded, from 0 to 1, and how large it is in bytes. */
  | { progress: number; size: number; of: "load" | "learn" };

declare const self: DedicatedWorkerGlobalScope;
const say = (answer: Answer, transfer: Transferable[] = []) => self.postMessage(answer, transfer);

const CACHE = "oa-models";

type Ort = typeof import("onnxruntime-web");
let ort: Ort;
let config: ModelFiles["config"];
let encoder: InferenceSession;
let decoder: InferenceSession;
const pictures = new Map<string, Record<string, Tensor>>();

// --- Getting ready ---------------------------------------------------------------------------

/** The little of a graphics card that is used here directly. TypeScript does not know it yet. */
interface Card {
  createBuffer(about: { size: number; usage: number }): CardBuffer;
  createCommandEncoder(): {
    copyBufferToBuffer(from: CardBuffer, at: number, to: CardBuffer, on: number, n: number): void;
    finish(): unknown;
  };
  queue: { submit(steps: unknown[]): void };
}
type CardBuffer = { destroy(): void };

/** Downloads files and says how far it is. Those with a checksum in the address are kept. */
function downloader(of: "load" | "learn") {
  const parts: { got: number; all: number }[] = [];
  const tell = () => {
    const sum = (key: "got" | "all") => parts.reduce((n, p) => n + p[key], 0);
    const size = sum("all");
    if (parts.every((p) => p.all)) say({ progress: Math.min(1, sum("got") / size), size, of });
  };
  return async (address: string, keep: boolean): Promise<Uint8Array<ArrayBuffer>> => {
    const part = { got: 0, all: 0 };
    parts.push(part);
    // Browsers have no such cache for pages without HTTPS. Then their usual one has to do.
    const cache = keep && "caches" in self ? await caches.open(CACHE).catch(() => null) : null;
    const known = await cache?.match(address);
    const response = known ?? (await fetch(address));
    if (!response.ok) throw new Error(`The server answered with an error (${response.status})`);
    const length = Number(response.headers.get("Content-Length")) || 1;
    // The length of a compressed file says how much is sent. These shrink to about a quarter.
    part.all = response.headers.get("Content-Encoding") === "gzip" ? length * 4 : length;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (let reader = response.body!.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      part.got += value.length;
      tell();
    }
    part.all = part.got;
    const whole = new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (cache && !known) await store(cache, address, whole).catch(() => {});
    return whole;
  };
}

/** Keeps a file, and forgets older versions of it. */
async function store(cache: Cache, address: string, content: Uint8Array<ArrayBuffer>) {
  const path = new URL(address, self.location.href).pathname;
  for (const old of await cache.keys())
    if (new URL(old.url).pathname === path) await cache.delete(old);
  const headers = { "Content-Length": String(content.length) };
  await cache.put(address, new Response(content, { headers }));
}

/** The public site has the larger runtime packed, because its host takes no file over 25 MB. */
async function unpacked(file: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (file[0] !== 0x1f) return file; // gzip begins with this, and WASM with a zero
  const stream = new Blob([file]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function load(model: ModelFiles): Promise<"webgpu" | "wasm"> {
  config = model.config;
  const gpu = await hasGpu();
  const download = downloader("load");
  const file = (name: string) => download(model.files[name]!, true);
  const absolute = (address: string) => new URL(address, self.location.href).href;
  const [runtime, binary, encoderGraph, encoderWeights, decoderGraph, decoderWeights] =
    await Promise.all([
      gpu ? import("onnxruntime-web/webgpu") : import("onnxruntime-web/wasm"),
      download(absolute(gpu ? gpuBinary : wasmBinary), false).then(unpacked),
      ...[...config.encoder, ...config.decoder].map(file),
    ] as const);
  ort = runtime;
  ort.env.logLevel = "error";
  ort.env.wasm.wasmBinary = binary;
  ort.env.wasm.wasmPaths = { mjs: absolute(gpu ? gpuCode : wasmCode) };
  ort.env.wasm.numThreads =
    !gpu && self.crossOriginIsolated
      ? Math.min(4, Math.ceil(navigator.hardwareConcurrency / 2))
      : 1;
  const start = (
    graph: Uint8Array,
    path: string,
    data: Uint8Array,
    more?: InferenceSession.SessionOptions,
  ) =>
    ort.InferenceSession.create(graph, {
      executionProviders: [gpu ? "webgpu" : "wasm"],
      externalData: [{ path, data }],
      logSeverityLevel: 3, // it warns about things that are as they should be
      ...more,
    });
  // What the encoder says stays on the graphics card, where the decoder needs it.
  encoder = await start(encoderGraph!, config.encoder[1], encoderWeights!, {
    ...(gpu && { preferredOutputLocation: "gpu-buffer" }),
  });
  decoder = await start(decoderGraph!, config.decoder[1], decoderWeights!);
  return gpu ? "webgpu" : "wasm";
}

// --- Looking and answering -------------------------------------------------------------------

let held: ImageBitmap | null = null;

async function hold(picture: ImageBitmap): Promise<void> {
  held?.close();
  held = picture;
}

/** A part of the picture that is kept, squeezed into a square. */
const cut = ({ x0, y0, x1, y1 }: Bounds, side: number): Promise<ImageBitmap> =>
  createImageBitmap(held!, x0, y0, x1 - x0, y1 - y0, {
    resizeWidth: side,
    resizeHeight: side,
    resizeQuality: "high",
  });

/** Pixels the way models were trained on them: one color after the other, around zero. */
function numbersOf(
  pixels: ImageBitmap,
  side: number,
  { mean, std }: { mean: number[]; std: number[] },
) {
  const canvas = new OffscreenCanvas(side, side).getContext("2d", { willReadFrequently: true })!;
  canvas.drawImage(pixels, 0, 0, side, side);
  pixels.close();
  const { data } = canvas.getImageData(0, 0, side, side);
  const input = new Float32Array(3 * side * side);
  for (let color = 0; color < 3; color++) {
    const [middle, spread] = [mean[color]! * 255, std[color]! * 255];
    for (let i = 0, at = color * side * side; i < side * side; i++)
      input[at + i] = (data[i * 4 + color]! - middle) / spread;
  }
  return new ort.Tensor("float32", input, [1, 3, side, side]);
}

async function read({ key, ...from }: Parameters<Calls["read"]>[0]): Promise<void> {
  const side = config.image_size;
  const pixels = "pixels" in from ? from.pixels : await cut(from.region, side);
  const input = numbersOf(pixels, side, config);
  const isFirst = pictures.size === 0;
  pictures.set(key, await encoder.run({ pixel_values: input }));
  // The first answer prepares the graphics card. Nobody should wait for that after a click.
  if (isFirst) await ask(key, { points: [[0.5, 0.5, true]], box: null }, UNIT);
}

async function forget(key: string): Promise<void> {
  for (const tensor of Object.values(pictures.get(key) ?? {})) tensor.dispose();
  pictures.delete(key);
}

const UNIT: Bounds = { x0: 0, y0: 0, x1: 1, y1: 1 };

async function ask(key: string, { points, box }: Prompt, { x0, y0, x1, y1 }: Bounds) {
  const side = config.image_size;
  const x = (at: number) => ((at - x0) / (x1 - x0)) * side;
  const y = (at: number) => ((at - y0) / (y1 - y0)) * side;
  const at = points.flatMap((p) => [x(p[0]), y(p[1])]);
  const inside: bigint[] = points.map((p) => (p[2] ? 1n : 0n));
  if (!box) {
    at.push(0, 0);
    inside.push(-1n);
  }
  const { Tensor } = ort;
  const said = await decoder.run({
    ...pictures.get(key)!,
    input_points: new Tensor("float32", at, [1, 1, inside.length, 2]),
    input_labels: new Tensor("int64", BigInt64Array.from(inside), [1, 1, inside.length]),
    input_boxes: box
      ? new Tensor("float32", [x(box.x0), y(box.y0), x(box.x1), y(box.y1)], [1, 1, 4])
      : new Tensor("float32", [], [1, 0, 4]),
  });
  return {
    masks: said.pred_masks!.data as Float32Array,
    scores: said.iou_scores!.data as Float32Array,
  };
}

let before: { grid: Float32Array; region: Bounds } | null = null;

/** The guess that is the same thing as before with finer edges, if there is one. */
function likeBefore(masks: Float32Array, region: Bounds): Float32Array[] {
  const cells = SIDE * SIDE;
  let best: { grid: Float32Array; alike: number } | null = null;
  for (let at = 0; before && at < masks.length; at += cells) {
    const grid = masks.subarray(at, at + cells);
    const alike = likeness(grid, region, before.grid, before.region);
    if (alike > (best?.alike ?? 0.85)) best = { grid, alike };
  }
  return best ? [best.grid] : [];
}

async function find(question: Question): Promise<Found | null> {
  const { key, region, kind } = question;
  const [width, height] = question.size;
  const { masks, scores } = await ask(key, question, region);
  let guesses = rank(masks, scores, question, region);
  if (question.guess === "closer") guesses = likeBefore(masks, region);
  const grid = guesses[Number(question.guess) || 0] ?? guesses[0];
  if (!grid) return null;
  if (question.guess !== "closer") before = { grid: grid.slice(), region };
  const form = formFrom(grid, question, region, question.size, kind);
  return (
    form && {
      ...form,
      reach: reachOf(guesses),
      region,
      guesses: guesses.length,
      isCutOff: isCutOff(grid, region, width, height),
      agrees: agrees(grid, question, region),
    }
  );
}

/** What the class allows, from what the model said about a part of the picture. */
function formFrom(
  grid: Float32Array,
  prompt: Prompt,
  region: Bounds,
  [width, height]: [number, number],
  kind: Outline["kind"],
): Form | null {
  const solid = fillHoles(closeSides(grid, region, width, height), prompt, region);
  const filled = fill(solid, region, width, height);
  const mask = maskOf(withoutSpecks(filled, prompt), width, height);
  if (!mask) return null;
  if (kind === "bbox") return { kind, data: toBox({ kind: "mask", data: mask }) };
  if (kind === "mask") {
    const outline = outlineOf(mask).map((ring) => Float32Array.from(ring.flat()));
    return { kind, data: mask, outline };
  }
  // The model sees the picture in cells, so more precision than a part of one is only noise.
  const cell = Math.max(region.x1 - region.x0, region.y1 - region.y0) / 256;
  const rings = outlineRings(mask, Math.max(1, cell * 0.2));
  return rings.length ? { kind, data: { rings } } : null;
}

// --- Finding everything that is alike --------------------------------------------------------

let finder: { session: InferenceSession; config: FinderFiles["config"]; tokens: Tokens } | null =
  null;
type Tokens = ReturnType<typeof tokenizer>;
const LOOKS = "looks";

async function fetchFinder({ files, config }: FinderFiles) {
  const download = downloader("learn");
  return Promise.all([config.model, config.vocabulary].map((name) => download(files[name]!, true)));
}

async function learn(config: FinderFiles["config"], files: Uint8Array[]): Promise<void> {
  const [model, vocabulary] = files as [Uint8Array, Uint8Array];
  const session = await ort.InferenceSession.create(withLooks(model, config.looks, LOOKS), {
    executionProviders: ["webgpu"],
    logSeverityLevel: 3,
  });
  finder = { session, config, tokens: tokenizer(new TextDecoder().decode(vocabulary)) };
}

async function search({ part, pixels: given, name, examples, like }: Search) {
  const { session, config, tokens } = finder!;
  const { ids, named } = sentence(name, tokens);
  const side = config.image_size;
  const pixels = given ?? (await cut(part, side));
  const whole = (numbers: number[]) =>
    new ort.Tensor("int64", BigInt64Array.from(numbers.map(BigInt)), [1, numbers.length]);
  const said = await session.run({
    pixel_values: numbersOf(pixels, side, config),
    pixel_mask: new ort.Tensor("int64", new BigInt64Array(side * side).fill(1n), [1, side, side]),
    input_ids: whole(ids),
    token_type_ids: whole(ids.map(() => 0)),
    attention_mask: whole(ids.map(() => 1)),
  });
  const data = (output: string) => said[output]!.data as Float32Array;
  const seen = { logits: data("logits"), boxes: data("pred_boxes"), looks: data(LOOKS) };
  return rate(seen, part, named, examples, like);
}

const AT_ONCE = 8;
const STORAGE = 0x80 | 0x8 | 0x4; // a buffer of the graphics card to compute with and to copy
const COMMON = "image_embeddings.2"; // the only features the decoder wants once for each question

/** The features of a picture so often that the decoder can answer several questions at once. */
function repeated(one: Tensor): Tensor {
  const { device } = ort.env.webgpu as unknown as { device: Card };
  const [, depth, height, width] = one.dims as [number, number, number, number];
  const size = depth * height * width * 4;
  const buffer = device.createBuffer({ size: size * AT_ONCE, usage: STORAGE });
  const steps = device.createCommandEncoder();
  for (let i = 0; i < AT_ONCE; i++)
    steps.copyBufferToBuffer(one.gpuBuffer as unknown as CardBuffer, 0, buffer, i * size, size);
  device.queue.submit([steps.finish()]);
  return ort.Tensor.fromGpuBuffer(buffer as never, {
    dataType: "float32",
    dims: [AT_ONCE, depth, height, width],
    dispose: () => buffer.destroy(),
  });
}

async function outline({ part, pixels, boxes, size, kind }: Outline): Promise<(Form | null)[]> {
  const key = "outline";
  const side = config.image_size;
  await read(pixels ? { key, pixels } : { key, region: part });
  const features = pictures.get(key)!;
  const many = repeated(features[COMMON]!);
  const { Tensor } = ort;
  const forms: (Form | null)[] = [];
  try {
    for (let from = 0; from < boxes.length; from += AT_ONCE) {
      const some = boxes.slice(from, from + AT_ONCE);
      const at = Array.from({ length: AT_ONCE }, (_, i) => some[i] ?? some[0]!).flatMap((b) => [
        ((b.x0 - part.x0) / (part.x1 - part.x0)) * side,
        ((b.y0 - part.y0) / (part.y1 - part.y0)) * side,
        ((b.x1 - part.x0) / (part.x1 - part.x0)) * side,
        ((b.y1 - part.y0) / (part.y1 - part.y0)) * side,
      ]);
      const said = await decoder.run({
        ...features,
        [COMMON]: many,
        input_points: new Tensor("float32", new Float32Array(AT_ONCE * 2), [AT_ONCE, 1, 1, 2]),
        input_labels: new Tensor("int64", new BigInt64Array(AT_ONCE).fill(-1n), [AT_ONCE, 1, 1]),
        input_boxes: new Tensor("float32", at, [AT_ONCE, 1, 4]),
      });
      const masks = said.pred_masks!.data as Float32Array;
      const scores = said.iou_scores!.data as Float32Array;
      const guesses = scores.length / AT_ONCE;
      const cells = guesses * SIDE * SIDE;
      for (const [i, box] of some.entries()) {
        const prompt = { points: [], box };
        const own = masks.subarray(i * cells, (i + 1) * cells);
        const [grid] = rank(own, scores.subarray(i * guesses, (i + 1) * guesses), prompt, part);
        forms.push(grid ? formFrom(grid, prompt, part, size, kind) : null);
      }
    }
  } finally {
    many.dispose();
    await forget(key);
  }
  return forms;
}

const calls = { load, hold, read, forget, find, search, outline };

// One after the other, because a model cannot do two things at once.
let last: Promise<unknown> = Promise.resolve();
const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
  const next = last.then(work);
  last = next.catch(() => {});
  return next;
};
self.onmessage = async ({ data: { id, call, input } }: MessageEvent<Request>) => {
  try {
    if (call === "learn") {
      const files = await fetchFinder(input); // takes long, and clicks are answered meanwhile
      await enqueue(() => learn(input.config, files));
      return say({ id, result: undefined });
    }
    const run = calls[call] as (input: unknown) => Promise<unknown>;
    say({ id, result: await enqueue(() => run(input)) });
  } catch (error) {
    say({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
