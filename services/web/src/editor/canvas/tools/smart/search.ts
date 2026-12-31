/**
 * What a detector says about a picture, turned into "these are the same as that one". The detector
 * looks for words, and proposes 900 places. How it sees each place is compared with how it sees the
 * example, which also works for things whose class has a name that says nothing.
 */
import { type Bounds, clamp } from "../../geometry";

/** Something that was found, and how much it is what somebody wants. */
export interface Rated {
  box: Bounds;
  score: number;
}
/** What the detector said about a part of a picture. */
export interface Seen {
  /** For each place, how well each token fits, before the sigmoid. */
  logits: Float32Array;
  /** For each place the middle and the size, as shares of the part. */
  boxes: Float32Array;
  /** For each place, 256 numbers that describe what is there. */
  looks: Float32Array;
}
/** What the example looks like to the detector. It stays valid in other parts of the picture. */
export type Likeness = number[];

const DEPTH = 256; // numbers for each place, and the room for tokens
// Chosen on 114 photos, aerial pictures and pictures of cells with one random object as example.
const BY_NAME = 0.2;
/** What is shown first: as good as this share of the best, but at least and at most this good. */
const FIRST = {
  example: { share: 0.87, least: 0.55, most: 0.77 },
  name: { share: 0.5, least: 0.1, most: 0.3 },
  even: { share: 0, least: 0.5, most: 0.5 }, // the model has done this already
};
export const SHOWN = 0.5; // the score of what is just good enough to be shown first
const MOST = 300;

export const areaOf = (b: Bounds): number => (b.x1 - b.x0) * (b.y1 - b.y0);
const sharedBy = (a: Bounds, b: Bounds): number =>
  Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
  Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

/** How much of two boxes is the same, from 0 to 1. */
export function overlapOf(a: Bounds, b: Bounds): number {
  const both = sharedBy(a, b);
  return both / (areaOf(a) + areaOf(b) - both || 1);
}
/** How much of the smaller box lies in the other one, from 0 to 1. */
const insideOf = (a: Bounds, b: Bounds): number =>
  sharedBy(a, b) / (Math.min(areaOf(a), areaOf(b)) || 1);

// --- Words -----------------------------------------------------------------------------------

const [START, END, DOT, UNKNOWN] = [101, 102, 1012, 100];

/** Cuts words into the pieces that the detector knows. */
export function tokenizer(vocabulary: string): (text: string) => number[] {
  const known = new Map(vocabulary.split("\n").map((word, i) => [word, i]));
  const pieces = (word: string): number[] => {
    const ids: number[] = [];
    for (let from = 0; from < word.length; ) {
      let to = word.length;
      while (to > from && !known.has((from ? "##" : "") + word.slice(from, to))) to -= 1;
      if (to === from) return [UNKNOWN];
      ids.push(known.get((from ? "##" : "") + word.slice(from, to))!);
      from = to;
    }
    return ids;
  };
  return (text) =>
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .split(/(\s+|[^\p{L}\p{N}])/u)
      .filter((word) => word.trim())
      .flatMap(pieces);
}

/** What to look for: the class by its name, and any object. The name is the first `named` tokens. */
export function sentence(name: string, tokens: (text: string) => number[]) {
  const words = tokens(name).slice(0, 64);
  const ids = [START, ...words, DOT, ...tokens("object"), DOT, END];
  return { ids, named: words.length };
}

// --- The model -------------------------------------------------------------------------------

/**
 * Adds what the detector knows about each place to what it says. The file has it as a value in
 * between. A second graph at the end of the file is merged into the first one, which is how the
 * format of ONNX is defined, so a few bytes are enough.
 */
export function withLooks(model: Uint8Array, value: string, name: string): Uint8Array<ArrayBuffer> {
  const text = (words: string) => [...new TextEncoder().encode(words)];
  const varint = (n: number): number[] =>
    n < 128 ? [n] : [(n & 127) | 128, ...varint(Math.floor(n / 128))];
  const part = (id: number, bytes: number[]) => [
    ...varint(id * 8 + 2),
    ...varint(bytes.length),
    ...bytes,
  ];
  const number = (id: number, value: number) => [...varint(id * 8), ...varint(value)];
  const float = 1; // the format's number for 32 bit
  const to = [...part(1, text("to")), ...number(3, float), ...number(20, 2)];
  const cast = [
    ...part(1, text(value)),
    ...part(2, text(name)),
    ...part(4, text("Cast")),
    ...part(5, to),
  ];
  const output = [...part(1, text(name)), ...part(2, part(1, number(1, float)))];
  const more = part(7, [...part(1, cast), ...part(12, output)]);
  const whole = new Uint8Array(model.length + more.length);
  whole.set(model);
  whole.set(more, model.length);
  return whole;
}

// --- Rating ----------------------------------------------------------------------------------

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

function toUnit(numbers: Float32Array | number[]): void {
  let sum = 0;
  for (const n of numbers) sum += n * n;
  const scale = 1 / (Math.sqrt(sum) || 1);
  for (let i = 0; i < numbers.length; i++) numbers[i] = numbers[i]! * scale;
}

/** The looks without what all places of the picture have in common, each with a length of one. */
function distinct(looks: Float32Array, count: number): Float32Array[] {
  const usual = new Float32Array(DEPTH);
  for (let i = 0; i < count * DEPTH; i++) usual[i % DEPTH]! += looks[i]! / count;
  return Array.from({ length: count }, (_, i) => {
    const look = looks.slice(i * DEPTH, (i + 1) * DEPTH);
    for (let k = 0; k < DEPTH; k++) look[k] = look[k]! - usual[k]!;
    toUnit(look);
    return look;
  });
}

/**
 * Everything in a part of the picture that is like the examples, or has the name when there are no
 * examples and no likeness from another part.
 *
 * @param named How many tokens the name has.
 */
export function rate(
  { logits, boxes, looks }: Seen,
  part: Bounds,
  named: number,
  examples: readonly Bounds[],
  known: Likeness | null = null,
): { found: Rated[]; like: Likeness | null } {
  const count = boxes.length / 4;
  const [width, height] = [part.x1 - part.x0, part.y1 - part.y0];
  const places: Bounds[] = [];
  const names: number[] = []; // how well the name fits
  const things: number[] = []; // how well the name or "object" fits
  for (let i = 0; i < count; i++) {
    const [x, y, w, h] = boxes.subarray(i * 4, i * 4 + 4) as unknown as [number, number, number, number]; // biome-ignore format: one line
    const across = (share: number) => part.x0 + clamp(share, 0, 1) * width;
    const down = (share: number) => part.y0 + clamp(share, 0, 1) * height;
    places.push({
      x0: across(x - w / 2),
      y0: down(y - h / 2),
      x1: across(x + w / 2),
      y1: down(y + h / 2),
    });
    const best = (from: number, to: number) =>
      sigmoid(Math.max(...logits.subarray(i * DEPTH + from, i * DEPTH + to)));
    names.push(named ? best(1, 1 + named) : 0);
    things.push(best(1, named + 3));
  }

  let like = known;
  const own = examples.length || known ? distinct(looks, count) : [];
  if (!like && examples.length) {
    like = new Array<number>(DEPTH).fill(0);
    for (const example of examples) {
      const fits = places.map((p) => overlapOf(p, example));
      const good = fits.flatMap((fit, i) => (fit > 0.6 ? [i] : []));
      const rank = (i: number) => fits[i]! + 0.1 * things[i]!;
      const chosen = good.length
        ? good
        : [places.reduce((best, _, i) => (rank(i) > rank(best) ? i : best), 0)];
      const sum = new Float32Array(DEPTH);
      for (const i of chosen)
        for (let k = 0; k < DEPTH; k++) sum[k]! += own[i]![k]! * things[i]! * fits[i]!;
      toUnit(sum);
      for (let k = 0; k < DEPTH; k++) like[k] = like[k]! + sum[k]!;
    }
    toUnit(like);
  }

  const found: Rated[] = [];
  for (let i = 0; i < count; i++) {
    let alike = 0;
    if (like) for (let k = 0; k < DEPTH; k++) alike += own[i]![k]! * like[k]!;
    const score = like ? BY_NAME * names[i]! + (1 - BY_NAME) * Math.max(0, alike) : names[i]!;
    found.push({ box: places[i]!, score });
  }
  return { found, like };
}

/**
 * Leaves the best of those that are about the same thing, and nothing that is labeled already. A
 * part of a label counts as labeled, too, unless the label is of another class: wheels in a car.
 *
 * @param by What the scores are about.
 * @returns Scores from 0 to 1. What has at least 0.5 is good enough to be shown first.
 */
export function sortOut<T extends Rated>(
  found: readonly T[],
  same: readonly Bounds[],
  others: readonly Bounds[],
  by: keyof typeof FIRST,
): T[] {
  const left: T[] = [];
  for (const one of found.toSorted((a, b) => b.score - a.score)) {
    if (left.length === MOST) break;
    const { box } = one;
    const covers = (b: Bounds) => overlapOf(b, box) > 0.5 || insideOf(b, box) > 0.8;
    if (same.some(covers) || left.some((l) => covers(l.box))) continue;
    if (others.some((b) => overlapOf(b, box) > 0.5)) continue;
    left.push(one);
  }
  const { share, least, most } = FIRST[by];
  const first = clamp(share * (left[0]?.score ?? 1), least, most);
  return left.flatMap((one) => {
    const { score } = one;
    const even =
      score < first
        ? (SHOWN * score) / first
        : SHOWN + ((1 - SHOWN) * (score - first)) / (1 - first);
    return even < SHOWN / 2 ? [] : [{ ...one, score: even }];
  });
}

// --- Parts of the picture --------------------------------------------------------------------

/** Moves a part of this size so that it lies in the picture, on whole pixels. */
function placed(x: number, y: number, side: number, [width, height]: readonly [number, number]) {
  const [w, h] = [Math.min(width, Math.ceil(side)), Math.min(height, Math.ceil(side))];
  const x0 = Math.round(clamp(x - w / 2, 0, width - w));
  const y0 = Math.round(clamp(y - h / 2, 0, height - h));
  return { x0, y0, x1: x0 + w, y1: y0 + h };
}

const VIEW = 800; // pixels that the detector sees of a part, in each direction
const ENOUGH = 28; // of them for a thing to be recognized
const MOST_PARTS = 16;

/**
 * Which parts of the picture the detector looks at: all of it, or when the example would be too
 * small to recognize, parts that overlap. The first one has the example in its middle.
 *
 * @param whole Where to look, when that is not all of the picture.
 */
export function partsFor(
  example: Bounds | undefined,
  size: readonly [number, number],
  whole: Bounds = { x0: 0, y0: 0, x1: size[0], y1: size[1] },
): [Bounds, ...Bounds[]] {
  const [width, height] = [whole.x1 - whole.x0, whole.y1 - whole.y0];
  if (!example) return [whole];
  const thing = Math.sqrt(areaOf(example));
  const share = Math.max(VIEW * 0.8, (thing * VIEW) / ENOUGH);
  const side = Math.max(share, Math.sqrt((width * height * 1.6) / MOST_PARTS));
  if (Math.max(width, height) < side * 1.25) return [whole];
  const reach = Math.min(
    side / 3,
    Math.max(example.x1 - example.x0, example.y1 - example.y0) * 1.5,
  );
  const middles = (from: number, all: number): number[] => {
    if (all <= side) return [from + all / 2];
    const steps = Math.ceil((all - side) / (side - reach));
    const first = from + side / 2;
    return Array.from({ length: steps + 1 }, (_, i) => first + ((all - side) * i) / steps);
  };
  const at = (x: number, y: number) => placed(x, y, side, size);
  return [
    at((example.x0 + example.x1) / 2, (example.y0 + example.y1) / 2),
    ...middles(whole.y0, height).flatMap((y) => middles(whole.x0, width).map((x) => at(x, y))),
  ];
}

/** Without what the edge of a part cuts off, which another part has completely. */
export function whollyIn(found: Rated[], part: Bounds, [width, height]: readonly [number, number]) {
  const near = (part.x1 - part.x0) * 0.004;
  return found.filter(
    ({ box }) =>
      (part.x0 === 0 || box.x0 > part.x0 + near) &&
      (part.y0 === 0 || box.y0 > part.y0 + near) &&
      (part.x1 === width || box.x1 < part.x1 - near) &&
      (part.y1 === height || box.y1 < part.y1 - near),
  );
}

/**
 * Which parts of the picture to look at from close up, so that small things get fine outlines too.
 * Each part serves as many boxes as possible.
 */
export function closeUps(
  boxes: readonly Bounds[],
  size: readonly [number, number],
): { part: Bounds; of: number[] }[] {
  const side = (b: Bounds) => Math.max(b.x1 - b.x0, b.y1 - b.y0);
  const left = new Set(boxes.keys());
  const parts: { part: Bounds; of: number[] }[] = [];
  for (const i of left) {
    const box = boxes[i]!;
    const [x, y] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
    const part = placed(x, y, Math.max(128, side(box) * 5), size);
    const margin = (part.x1 - part.x0) * 0.04;
    const fits = (b: Bounds) =>
      (part.x0 === 0 || b.x0 > part.x0 + margin) &&
      (part.y0 === 0 || b.y0 > part.y0 + margin) &&
      (part.x1 === size[0] || b.x1 < part.x1 - margin) &&
      (part.y1 === size[1] || b.y1 < part.y1 - margin);
    const of = [...left].filter(
      (j) => j === i || (fits(boxes[j]!) && side(boxes[j]!) > side(box) / 2.5),
    );
    for (const j of of) left.delete(j);
    parts.push({ part, of });
  }
  return parts;
}
