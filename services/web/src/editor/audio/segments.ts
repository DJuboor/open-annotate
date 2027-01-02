/** Segments of a recording: their order, their lanes, what they leave out, and their texts. */
import { clock } from "@/lib/format";
import type { Draft, EditorSession } from "../session";
import { isSuggestion, type Label, type LabelOf, type Labels, newId } from "../types";

export type SegmentLabel = LabelOf<"segment">;
export interface Range {
  readonly start: number;
  readonly end: number;
}
/** 12.3 s, and from a minute on 4:57. */
export const lengthOf = ({ start, end }: Range): string =>
  end - start < 60_000 ? `${((end - start) / 1000).toFixed(1)} s` : clock(end - start, 0);

/** The frequencies of a sound, in Hz. */
export interface Band {
  readonly low: number;
  readonly high: number;
}
/** A stretch of time, or with frequencies a box on the spectrogram. */
export interface Area extends Range {
  readonly band?: Band;
}

export interface Segment extends Area {
  readonly id: string;
  readonly text: string;
  readonly label: SegmentLabel;
}

/** Labels never change in place, so the same label gives the same segment, and is drawn once. */
const known = new WeakMap<SegmentLabel, Segment>();

/** The segments among labels, in the order of time. */
export function segmentsIn(labels: Iterable<Label>): Segment[] {
  const found: Segment[] = [];
  for (const label of labels) {
    if (label.kind !== "segment") continue;
    let segment = known.get(label);
    if (!segment) {
      const { start_ms: start, end_ms: end, text, low_hz: low, high_hz: high } = label.data;
      segment = { id: label.id, start, end, text: text ?? "", label };
      if (low != null && high != null) segment = { ...segment, band: { low, high } };
      known.set(label, segment);
    }
    found.push(segment);
  }
  return found.sort((a, b) => a.start - b.start || a.end - b.end);
}

let last: { labels: Labels; segments: Segment[] } | null = null;
/** The same for the labels of the session, which many parts of the screen ask for. */
export function segmentsOf(labels: Labels): Segment[] {
  if (last?.labels !== labels) last = { labels, segments: segmentsIn(labels.values()) };
  return last.segments;
}

const TOUCHING = 1; // ms between labels that lie next to each other all the same

/**
 * Gives a stretch a class, or takes what is there away. What was there is cut, and what touches it
 * with the same class becomes one label with it.
 */
export function paint(
  draft: Draft,
  there: readonly Segment[],
  { start, end }: Range,
  classId: string | null,
): void {
  const joined: Segment[] = [];
  for (const segment of there) {
    const { label } = segment;
    if (segment.start > end + TOUCHING || segment.end < start - TOUCHING) continue;
    if (label.class_id === classId) {
      joined.push(segment);
      continue;
    }
    const before = start - segment.start > TOUCHING;
    const after = segment.end - end > TOUCHING;
    const cut = (part: Partial<SegmentLabel["data"]>) => ({ ...label.data, ...part });
    if (segment.start >= end - TOUCHING || segment.end <= start + TOUCHING) continue;
    if (before) draft.put({ ...label, data: cut({ end_ms: start }) });
    const rest = { ...label, data: cut({ start_ms: end }) };
    if (after && before)
      draft.put({ ...rest, id: newId(), edited: label.source !== "human" || label.edited });
    else if (after) draft.put(rest);
    else if (!before) draft.remove(segment.id);
  }
  if (!classId) return;
  const [one, ...others] = joined;
  // Whoever says the same as a suggestion has checked it when all of it was marked.
  const isChecked = !!one && one.start >= start - TOUCHING && one.end <= end + TOUCHING;
  const data = {
    start_ms: Math.min(start, ...joined.map((s) => s.start)),
    end_ms: Math.max(end, ...joined.map((s) => s.end)),
  };
  for (const { id } of others) draft.remove(id);
  if (one) {
    const edited = one.label.edited || (isChecked && one.label.source !== "human");
    const isSame =
      data.start_ms === one.start && data.end_ms === one.end && edited === one.label.edited;
    if (!isSame) draft.put({ ...one.label, data: { ...one.label.data, ...data }, edited });
  } else
    draft.put({
      ...{ id: newId(), class_id: classId, kind: "segment", data, attributes: {} },
      ...{ source: "human", confidence: null, edited: false },
    } as SegmentLabel);
}

/** Whether two lists cover the same times with the same classes, whatever the texts are. */
export const sameTimes = (a: readonly Segment[], b: readonly Segment[]): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((s, i) => {
      const o = b[i]!;
      return (
        s === o || (s.start === o.start && s.end === o.end && s.label.class_id === o.label.class_id)
      );
    }));

export const shared = (a: Range, b: Range): number =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/**
 * The view in which somebody can judge a part: all of it, and at least so many pixels wide. It stays
 * as it was when it shows that, and what it goes to comes to its middle.
 */
export function viewOn(
  { start, end }: Range,
  { from, scale }: { from: number; scale: number },
  width: number,
  least: number,
): { from: number; scale: number } {
  const length = end - start;
  const now = width / scale;
  const span = length && length * scale < least ? length * 3 : Math.max(now, length * 1.2);
  // A moment has no width and is judged by what is around it.
  if (length && span === now && start >= from && end <= from + now) return { from, scale };
  return { from: start + (length - span) / 2, scale: width / span };
}

/** The names that somebody else's numbered classes have among mine, by who shares most time. */
export function sameVoices(
  mine: readonly Segment[],
  theirs: readonly Segment[],
  numbered: ReadonlyMap<string, string>,
): Map<string, string> {
  const times = new Map<string, { from: string; to: string; time: number }>();
  for (const a of theirs) {
    for (const b of mine) {
      if (b.start >= a.end) break;
      const [from, to] = [a.label.class_id, b.label.class_id];
      if (!numbered.has(from) || numbered.get(from) !== numbered.get(to)) continue;
      const pair = times.get(`${from} ${to}`) ?? { from, to, time: 0 };
      times.set(`${from} ${to}`, { ...pair, time: pair.time + shared(a, b) });
    }
  }
  const names = new Map<string, string>();
  const taken = new Set<string>();
  const pick = (from: string, to: string | undefined) => {
    if (to && !names.has(from) && !taken.has(to)) names.set(from, to) && taken.add(to);
  };
  for (const { from, to } of [...times.values()].sort((a, b) => b.time - a.time)) pick(from, to);
  // Whoever is not there in mine keeps a number of their own.
  const used = new Set(mine.map((s) => s.label.class_id));
  for (const { label } of theirs) {
    const from = label.class_id;
    const free = [...numbered.keys()].filter(
      (id) => numbered.get(id) === numbered.get(from) && !taken.has(id) && !used.has(id),
    );
    if (numbered.has(from)) pick(from, free.includes(from) ? from : free[0]);
  }
  return names;
}

/** Gives overlapping segments different rows: the first row that is free. */
export function stack(segments: readonly Range[]): { rows: number[]; count: number } {
  const ends: number[] = [];
  const rows = segments.map(({ start, end }) => {
    const free = ends.findIndex((e) => e <= start);
    const row = free < 0 ? ends.length : free;
    ends[row] = end;
    return row;
  });
  return { rows, count: Math.max(1, ends.length) };
}

/**
 * Where somebody goes on who was here before: after the last segment that a person made or
 * checked. The start for reviewers, who look at all of it.
 */
export const resumeAt = ({ stage, state }: EditorSession): number =>
  stage !== "annotate" || state.readOnly
    ? 0
    : Math.max(
        0,
        ...segmentsOf(state.labels)
          .filter(({ label }) => !isSuggestion(label))
          .map((s) => s.end),
      );

/** What is left of ranges (sounds, or the whole recording) after taking out all segments. */
export function uncovered(
  ranges: readonly Range[],
  segments: readonly Range[],
  shortest: number,
): Range[] {
  const left: Range[] = [];
  let i = 0; // no segment before this one reaches the current range
  for (const range of ranges) {
    let start = range.start;
    while (i < segments.length && segments[i]!.end <= start) i++;
    for (let k = i; k < segments.length && segments[k]!.start < range.end; k++) {
      const segment = segments[k]!;
      if (segment.start - start >= shortest) left.push({ start, end: segment.start });
      start = Math.max(start, segment.end);
    }
    if (range.end - start >= shortest) left.push({ start, end: range.end });
  }
  return left;
}

/** The words of a text, by where they begin and end in it. */
export function wordsOf(text: string): Range[] {
  return [...new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)]
    .filter((w) => w.isWordLike)
    .map(({ index, segment }) => ({ start: index, end: index + segment.length }));
}

/** The word that is probably said at a time, as if every letter took as long as the others. */
export function wordAt({ start, end, text }: Segment, time: number): Range | undefined {
  const at = ((time - start) / (end - start)) * text.length;
  return wordsOf(text).findLast((w, i) => w.start <= at || !i);
}

/** The word before or after a place in a text. */
export function nextWord(text: string, from: Range, step: 1 | -1): Range | undefined {
  const words = wordsOf(text);
  return step > 0
    ? words.find((w) => w.start >= from.end)
    : words.findLast((w) => w.end <= from.start);
}

/**
 * The tags for what is not a word, such as [laughter] and (??), as the instructions and the
 * descriptions of the classes write them. Links and checkboxes look similar and are none.
 */
export function tagsIn(...texts: (string | null | undefined)[]): string[] {
  const found = texts.flatMap(
    (t) => t?.match(/\[\p{L}[\p{L}\d _-]{0,30}\](?![([:])|\(\?+\)/gu) ?? [],
  );
  return [...new Set(found)];
}

/** A text in pieces, so that tags which the project does not have can be marked. */
export function withUnknown(
  text: string,
  tags: readonly string[],
): { text: string; at: number; isUnknown: boolean }[] {
  if (!tags.length) return [{ text, at: 0, isUnknown: false }];
  let at = 0;
  return text.split(/(\[[^\][]*\])/).map((part) => {
    const piece = { text: part, at, isUnknown: /^\[/.test(part) && !tags.includes(part) };
    at += part.length;
    return piece;
  });
}

/** The same with the words that have a time, each as a piece of its own. */
export function piecesOf<W extends Range>(
  text: string,
  tags: readonly string[],
  words: readonly W[],
): { text: string; at: number; isUnknown: boolean; word?: W }[] {
  return withUnknown(text, tags).flatMap((piece) => {
    const end = piece.at + piece.text.length;
    const inside = words.filter((w) => w.start < end && w.end > piece.at);
    if (piece.isUnknown || !inside.length) return piece;
    const parts: { text: string; at: number; isUnknown: boolean; word?: W }[] = [];
    let at = piece.at;
    const until = (to: number, word?: W) => {
      if (to > at) parts.push({ text: text.slice(at, to), at, isUnknown: false, word });
      at = Math.max(at, to);
    };
    for (const word of inside) {
      until(word.start);
      until(Math.min(word.end, end), word);
    }
    until(end);
    return parts;
  });
}

export const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

export function joinTexts(texts: readonly string[]): string {
  return texts
    .map((t) => t.trim())
    .filter(Boolean)
    .reduce((all, text) => {
      const glued = NO_SPACES.test(all.slice(-1)) && NO_SPACES.test(text.slice(0, 1));
      return all + (all && !glued ? " " : "") + text;
    }, "");
}

/** Divides a text at a position. Without one, between words close to a share of its length. */
export function splitText(text: string, at: number | { share: number }): [string, string] {
  let index = typeof at === "number" ? at : Math.round(text.length * at.share);
  if (typeof at !== "number") {
    const breaks = [0, ...Array.from(text.matchAll(/\s+/g), (m) => m.index), text.length];
    const far = (b: number) => Math.abs(b - index);
    index = NO_SPACES.test(text)
      ? index
      : breaks.reduce((best, b) => (far(b) < far(best) ? b : best));
  }
  return [text.slice(0, index).trim(), text.slice(index).trim()];
}
