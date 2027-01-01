/**
 * When each word of a segment is said. A word lies in the text between two places, and the words
 * of a segment together are its text. While somebody types, words that stay keep their times, and
 * new ones get those of what they stand for, or lie between their neighbors.
 */
import type { Schemas } from "@/api/client";
import { NO_SPACES, type Range, type Segment, type SegmentLabel } from "./segments";

export type Word = Schemas["Word"];
/** A word with its place in the text: start and end are characters of it. */
export interface Placed extends Range {
  readonly word: Word;
  readonly index: number;
}

/**
 * Below this, it is worth listening again. In calls and meetings that is 4 to 7 of 100 words of
 * Cohere Transcribe, of which every third or fourth is wrong. Most wrong words are above it.
 */
export const SURE = 0.6;
export const isUnsure = ({ confidence }: Word): boolean => confidence != null && confidence < SURE;

const known = new WeakMap<SegmentLabel, Placed[]>();

/** The words of a segment that have a time, with their places in its text. */
export function placedIn({ label, text }: Pick<Segment, "label" | "text">): Placed[] {
  let found = known.get(label);
  if (!found) {
    found = place(label.data.words ?? [], text);
    known.set(label, found);
  }
  return found;
}

function place(words: readonly Word[], text: string): Placed[] {
  let at = 0;
  return words.map((word, index) => {
    while (/\s/.test(text[at] ?? "")) at++;
    const start = at;
    for (const letter of word.text.replace(/\s+/g, "")) {
      while (/\s/.test(text[at] ?? "")) at++;
      at += letter.length;
    }
    return { word, index, start, end: at };
  });
}

/** The word that is said at a time: the last one that has begun, as long as it is not over. */
export function spokenAt(placed: readonly Placed[], now: number): Placed | undefined {
  const last = placed.findLast(({ word }) => word.start_ms <= now);
  return last && now < last.word.end_ms ? last : undefined;
}

/** A text in the pieces that get a time: between spaces, or words where there are none. */
export function pieces(text: string): string[] {
  return (text.match(/\S+/g) ?? []).flatMap((part) => {
    if (!NO_SPACES.test(part)) return part;
    const found: string[] = [];
    for (const { segment, isWordLike } of new Intl.Segmenter(undefined, {
      granularity: "word",
    }).segment(part)) {
      if (isWordLike || !found.length) found.push(segment);
      else found[found.length - 1] += segment;
    }
    return found;
  });
}

/**
 * The words of a text that was changed.
 *
 * @param text What it says now.
 * @param before What it said, and its words then.
 * @param range When the segment begins and ends.
 */
export function wordsFor(
  text: string,
  before: { text: string; words: readonly Word[] },
  range: Range,
): Word[] | null {
  const old = place(before.words, before.text);
  const isGlued = (all: string, at: number) => at < all.length && at > 0 && !/\s/.test(all[at]!);
  // What is the same at both ends stays, which also keeps words of texts without spaces.
  let same = 0;
  while (same < text.length && text[same] === before.text[same]) same++;
  let first = 0;
  while (
    first < old.length &&
    old[first]!.end <= same &&
    isGlued(before.text, old[first]!.end) === isGlued(text, old[first]!.end)
  )
    first++;
  const left = first ? old[first - 1]!.end : 0;
  const longer = text.length - before.text.length;
  let end = before.text.length;
  while (end > left && end + longer > left && before.text[end - 1] === text[end + longer - 1])
    end--;
  const isGluedBefore = (all: string, at: number) => at > 0 && !/\s/.test(all[at - 1]!);
  let last = old.length;
  while (
    last > first &&
    old[last - 1]!.start >= end &&
    isGluedBefore(before.text, old[last - 1]!.start) ===
      isGluedBefore(text, old[last - 1]!.start + longer)
  )
    last--;
  const right = last < old.length ? old[last]!.start + longer : text.length;

  const middle = match(
    old.slice(first, last).map((p) => p.word),
    pieces(text.slice(left, right)),
    (old[first - 1]?.word.end_ms ?? range.start) as number,
    (old[last]?.word.start_ms ?? range.end) as number,
  );
  const words = [...before.words.slice(0, first), ...middle, ...before.words.slice(last)];
  return words.length ? words : null;
}

/** What stands around a word and is not written in it, but a tag such as [laughter] is one. */
const AROUND = /^[\p{Ps}\p{Pi}\p{Pf}"¡¿]+|[.,!?;:…。、！？\p{Pe}\p{Pi}\p{Pf}"]+$/gu;
/** The words of a sentence, as each of them gets a stretch of its own. */
export const wordsIn = (text: string): string[] =>
  pieces(text)
    .map((word) => (/^\[.*\]$/.test(word) ? word : word.replace(AROUND, "")))
    .filter(Boolean);

/** Signs of the IPA that say more about the sound before them, and those about the next one. */
const AFTER = /^[\p{Lm}\p{Sk}\p{M}]+$/u;
const BEFORE = /^[ˈˌ]$/;
const TIE = /[\u0361\u035c]$/;
/** The sounds of a word: letters with all that belongs to them, such as tʰ, aː and t͡ʃ. */
export function soundsIn(text: string): string[] {
  const found: string[] = [];
  let next = "";
  for (const { segment: letter } of new Intl.Segmenter(undefined, {
    granularity: "grapheme",
  }).segment(text.normalize("NFC"))) {
    if (BEFORE.test(letter)) next += letter;
    else if (found.length && (AFTER.test(letter) || TIE.test(found.at(-1)!)))
      found[found.length - 1] += letter;
    else if (/[\p{L}\p{N}\p{S}ʔ|ǃ]/u.test(letter)) {
      found.push(next + letter);
      next = "";
    }
  }
  return found;
}

/** The parts of a word as linguists write them: wui-ri=la is wui, -ri and =la. */
export const partsIn = (text: string): string[] =>
  wordsIn(text).flatMap((word) => word.split(/(?<=[^-=~])(?=[-=~][^-=~])/));

/** Times for pieces of text in place of some words. What both have keeps its time. */
export function match(
  old: readonly Word[],
  now: readonly string[],
  from: number,
  to: number,
): Word[] {
  const pairs = common(
    old.map((w) => w.text),
    now,
  );
  const found: Word[] = [];
  let [i, k] = [0, 0];
  for (const [a, b] of [...pairs, [old.length, now.length] as const]) {
    const gone = old.slice(i, a);
    const fresh = now.slice(k, b);
    if (gone.length === fresh.length)
      fresh.forEach((text, n) => {
        const { start_ms, end_ms } = gone[n]!;
        found.push({ start_ms, end_ms, text });
      });
    else {
      const start = gone[0]?.start_ms ?? found.at(-1)?.end_ms ?? from;
      const end = gone.at(-1)?.end_ms ?? old[a]?.start_ms ?? to;
      found.push(...spread(fresh, start, end));
    }
    if (old[a]) found.push(old[a]);
    [i, k] = [a + 1, b + 1];
  }
  return found;
}

/** Gives words that came between two others, where there was no time left, a part of one beside them. */
export function withRoom(words: readonly Word[], least: number): Word[] {
  const isShort = (w: Word | undefined) => !!w && w.end_ms - w.start_ms < least;
  const found = [...words];
  for (let i = 0; i < found.length; i++) {
    if (!isShort(found[i])) continue;
    let end = i + 1;
    while (isShort(found[end])) end++;
    const from = i ? i - 1 : i;
    if (!i && end < found.length) end++;
    const { start_ms } = found[from]!;
    const shared = spread(found.slice(from, end).map((w) => w.text), start_ms, found[end - 1]!.end_ms); // biome-ignore format: one thought
    for (const [k, { start_ms, end_ms }] of shared.entries())
      found[from + k] = { ...found[from + k]!, start_ms, end_ms };
    i = end - 1;
  }
  return found;
}

/** Pieces one after the other, as if every letter took as long as the others. */
function spread(texts: readonly string[], start: number, end: number): Word[] {
  const all = texts.reduce((sum, t) => sum + t.length, 0);
  let before = 0;
  const at = () => Math.round(start + ((end - start) * before) / all);
  return texts.map((text) => {
    const start_ms = at();
    before += text.length;
    return { start_ms, end_ms: at(), text };
  });
}

/** The places of the longest list of texts that both have in the same order. */
function common(a: readonly string[], b: readonly string[]): (readonly [number, number])[] {
  const length = a.map(() => new Uint16Array(b.length + 1));
  length.push(new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let k = b.length - 1; k >= 0; k--)
      length[i]![k] =
        a[i] === b[k]
          ? length[i + 1]![k + 1]! + 1
          : Math.max(length[i + 1]![k]!, length[i]![k + 1]!);
  const found: [number, number][] = [];
  for (let i = 0, k = 0; i < a.length && k < b.length; ) {
    if (a[i] === b[k]) found.push([i++, k++]);
    else if (length[i + 1]![k]! >= length[i]![k + 1]!) i++;
    else k++;
  }
  return found;
}

/** The same words inside of other times, after an edge of their segment moved. */
export function within(words: readonly Word[], { start, end }: Range): Word[] {
  const inside = (ms: number) => Math.round(Math.max(start, Math.min(end, ms)));
  return words.map((w) => ({ ...w, start_ms: inside(w.start_ms), end_ms: inside(w.end_ms) }));
}

/** The place between two words that is closest to a time: how many are before it, and when it is. */
export function gapAt(words: readonly Word[], time: number): { count: number; at: number } | null {
  let best: { count: number; at: number } | null = null;
  for (let count = 1; count < words.length; count++) {
    const [end, start] = [words[count - 1]!.end_ms, words[count]!.start_ms];
    // In a pause it is where somebody wants it, and otherwise where one word becomes the other.
    const at = Math.round(Math.max(end, Math.min(start, time)));
    if (!best || Math.abs(at - time) < Math.abs(best.at - time)) best = { count, at };
  }
  return best;
}

/** An edge between words, and the words that begin and end there. */
export interface Edge {
  readonly at: number;
  /** The word that ends here, and the one that begins here. */
  readonly before?: number;
  readonly after?: number;
}

/** The edges of words inside of a segment. Where two words touch, they share one. */
export function edgesOf(words: readonly Word[], { start, end }: Range): Edge[] {
  const found: Edge[] = [];
  words.forEach((word, i) => {
    const last = found.at(-1);
    if (last?.before === i - 1 && last.at === word.start_ms)
      found[found.length - 1] = { ...last, after: i };
    else if (word.start_ms > start) found.push({ at: word.start_ms, after: i });
    if (word.end_ms < end) found.push({ at: word.end_ms, before: i });
  });
  return found;
}

/** Words after one of their edges moved. It stays between the edges next to it. */
export function moved(words: readonly Word[], edge: Edge, to: number, range: Range): Word[] {
  const low =
    edge.before !== undefined
      ? words[edge.before]!.start_ms
      : (words[edge.after! - 1]?.end_ms ?? range.start);
  const high =
    edge.after !== undefined
      ? words[edge.after]!.end_ms
      : (words[edge.before! + 1]?.start_ms ?? range.end);
  const at = Math.round(Math.max(low, Math.min(high, to)));
  return words.map((word, i) => {
    if (i === edge.before) return { ...word, end_ms: at };
    return i === edge.after ? { ...word, start_ms: at } : word;
  });
}
