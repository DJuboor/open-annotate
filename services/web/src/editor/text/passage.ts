/**
 * A text and the places in it. The server counts Unicode code points and browsers count UTF-16
 * units, so labels are converted when they are read and written; everything in between is units.
 * Formatted text is what the page shows of some Markdown. Its labels are about the Markdown.
 */
import type { Place } from "@/ui/places";

export interface Range {
  readonly start: number;
  readonly end: number;
}

/** What formatted text was made from. */
export interface Formatted {
  /** The Markdown of every block, and where the blocks start in what it shows. */
  markdown: readonly string[];
  blocks: readonly number[];
  places: readonly Place[];
}

interface Token extends Range {
  space: boolean;
  /** Something the cursor stops at: a word, a number, an emoji or a sign such as €. */
  stop: boolean;
}

const BLOCK = 700; // paragraphs are drawn together until there are this many characters
const LONGEST = 2400; // and longer paragraphs are cut
const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });
const LETTERS = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SIGN = /[\p{Extended_Pictographic}\p{S}]/u;
const LETTER = /[\p{L}\p{N}]/u;
const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_]/u;
// Written without spaces, so there is no telling where a word ends.
const UNSPACED =
  /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}]/u;
const RIGHT_TO_LEFT = /[\p{scx=Arab}\p{scx=Hebr}\p{scx=Syrc}\p{scx=Thaa}\p{scx=Nkoo}]/u;

const inWord = (character: string | undefined): boolean =>
  !!character && WORD_CHARACTER.test(character) && !UNSPACED.test(character);

export class Passage {
  /** Where the pieces start that are drawn together, and the end of the text. */
  readonly blocks: readonly number[];
  /** Characters that take two units. */
  private readonly pairs: number[] = [];
  private readonly tokens = new Map<number, Token[]>();
  /** The words of the item, when it says what they are. */
  private readonly given: readonly Token[] | null;
  /** Formulas are marked as a whole. */
  private readonly formulas: readonly Range[];

  /**
   * @param text What is on the page.
   * @param words Where each word starts and ends, in code points. An item has them when its labels
   *   have to fit words that somebody else chose, such as those of a benchmark.
   */
  constructor(
    readonly text: string,
    words?: readonly (readonly [number, number])[] | null,
    readonly formatted?: Formatted,
  ) {
    const source = formatted?.markdown.join("") ?? text;
    for (const match of source.matchAll(/[\u{10000}-\u{10ffff}]/gu)) this.pairs.push(match.index);
    this.blocks = formatted?.blocks ?? cut(text);
    this.formulas = (formatted?.places ?? [])
      .filter((p) => p.isFormula)
      .map((p) => ({ start: p.at, end: p.at + p.text.length }));
    this.given = words?.length ? this.between(words) : null;
  }

  /** Words, and what stands between them. */
  private between(words: readonly (readonly [number, number])[]): Token[] {
    const tokens: Token[] = [];
    const add = (start: number, end: number, isWord: boolean) => {
      const said = this.text.slice(start, end);
      const space = !isWord || !said.trim();
      if (end > start)
        tokens.push({ start, end, space, stop: !space && (LETTER.test(said) || SIGN.test(said)) });
    };
    let at = 0;
    for (const [from, to] of [...words].sort((a, b) => a[0] - b[0])) {
      const [start, end] = [Math.max(at, this.toUnit(from)), this.toUnit(to)];
      if (end <= start) continue;
      add(at, start, false);
      add(start, end, true);
      at = end;
    }
    add(at, this.text.length, false);
    return tokens;
  }

  private toUnit(point: number): number {
    return Math.max(0, point + countUntil(this.pairs, (unit, i) => unit - i < point));
  }

  /** What the page shows of a label. Nothing, when it is about signs such as the ** of bold. */
  unitsOf({ start, end }: Range): Range {
    const [from, to] = [this.toUnit(start), this.toUnit(end)];
    const { places } = this.formatted ?? {};
    if (!places) {
      const last = this.text.length;
      return { start: Math.min(last, from), end: Math.min(last, to) };
    }
    let units = { start: Number.POSITIVE_INFINITY, end: -1 };
    for (const p of places) {
      if (p.to <= from || p.from >= to) continue;
      const cut = isSplit(p);
      units = {
        start: Math.min(units.start, p.at + (cut ? Math.max(0, from - p.from) : 0)),
        end: Math.max(units.end, p.at + p.text.length - (cut ? Math.max(0, p.to - to) : 0)),
      };
    }
    if (units.end >= 0) return units;
    const near = places.find((p) => p.from >= from)?.at ?? this.text.length;
    return { start: near, end: near };
  }

  /** Where words of the page stand in the text that labels are about. */
  pointsOf({ start, end }: Range): Range {
    let units = { start, end };
    if (this.formatted) {
      units = { start: Number.POSITIVE_INFINITY, end: 0 };
      for (const p of this.formatted.places) {
        const until = p.at + p.text.length;
        if (until <= start || p.at >= end) continue;
        const cut = isSplit(p);
        // A note stands at the end of the page, and may stand anywhere in the source.
        units = {
          start: Math.min(units.start, p.from + (cut ? Math.max(0, start - p.at) : 0)),
          end: Math.max(units.end, p.to - (cut ? Math.max(0, until - end) : 0)),
        };
      }
    }
    const point = (unit: number) => unit - countUntil(this.pairs, (pair) => pair < unit);
    return { start: point(units.start), end: point(units.end) };
  }

  /** A label with other ends. One that stays keeps its exact place, also among signs. */
  moved<T extends Range>(label: T, to: Range): T {
    const before = this.unitsOf(label);
    const { start, end } = this.pointsOf(to);
    return {
      ...label,
      start: to.start === before.start ? label.start : start,
      end: to.end === before.end ? label.end : end,
    };
  }

  /** The block that the character at this place belongs to. */
  blockAt(unit: number): number {
    const starts = countUntil(this.blocks, (start) => start <= unit);
    return Math.max(0, Math.min(this.blocks.length - 2, starts - 1));
  }

  slice({ start, end }: Range): string {
    return this.text.slice(start, end);
  }

  private tokensOf(block: number): Token[] {
    let tokens = this.tokens.get(block);
    if (!tokens) {
      const from = this.blocks[block]!;
      const to = this.blocks[block + 1]!;
      const text = this.text.slice(from, to);
      if (this.given) tokens = this.given.filter((t) => t.end > from && t.start < to);
      else
        tokens = Array.from(WORDS.segment(text), ({ segment, index, isWordLike }) => ({
          start: from + index,
          end: from + index + segment.length,
          space: !segment.trim(),
          stop: !!isWordLike || SIGN.test(segment),
        }));
      tokens = this.formulas
        .filter((f) => f.start >= from && f.end <= to)
        .reduce(
          (all, { start, end }) => [
            ...all.filter((t) => t.end <= start),
            { start, end, space: false, stop: true },
            ...all.filter((t) => t.start >= end),
          ],
          tokens,
        );
      this.tokens.set(block, tokens);
    }
    return tokens;
  }

  /** The same place, or the end of the formula that it lies in. */
  private outside(unit: number, step: 1 | -1): number {
    const formula = this.formulas.find((f) => f.start < unit && unit < f.end);
    return formula?.[step > 0 ? "end" : "start"] ?? unit;
  }

  /** The nearest token in a direction that passes a test. */
  private seek(from: number, step: 1 | -1, test: (token: Token) => boolean): Token | null {
    for (let b = this.blockAt(from); b >= 0 && b < this.blocks.length - 1; b += step) {
      const tokens = this.tokensOf(b);
      const found = step > 0 ? tokens.find(test) : tokens.findLast(test);
      if (found) return found;
    }
    return null;
  }

  private tokenAt(unit: number): Token | undefined {
    return this.tokensOf(this.blockAt(unit)).find((t) => t.start <= unit && unit < t.end);
  }

  /** Grows a selection to whole words, without the spaces around them. */
  snap({ start, end }: Range): Range | null {
    const trimmed = this.trim({ start, end });
    if (!trimmed) return null;
    return {
      start: this.tokenAt(trimmed.start)?.start ?? trimmed.start,
      end: this.tokenAt(trimmed.end - 1)?.end ?? trimmed.end,
    };
  }

  trim({ start, end }: Range): Range | null {
    const text = this.text.slice(start, end);
    if (!text.trim()) return null;
    return {
      start: this.outside(end - text.trimStart().length, -1),
      end: this.outside(start + text.trimEnd().length, 1),
    };
  }

  wordAt(unit: number): Range | null {
    const token = this.tokenAt(unit);
    return token?.stop ? token : null;
  }

  /** The first word after a place, or the last one before it. */
  word(from: number, step: 1 | -1): Range | null {
    return this.seek(from, step, (t) => t.stop && (step > 0 ? t.start >= from : t.end <= from));
  }

  /** Moves one end of a range by a word or a sign. */
  stretch(range: Range, side: "start" | "end", step: 1 | -1): Range {
    const from = range[side];
    const token = this.seek(from, step, (t) =>
      t.space ? false : step > 0 ? t[side] > from : t[side] < from,
    );
    const next = token && { ...range, [side]: token[side] };
    return next && next.start < next.end ? next : range;
  }

  /** Moves one end of a range by a letter with its accents, and over the spaces before it. */
  nudge(range: Range, side: "start" | "end", step: 1 | -1): Range {
    const from = range[side];
    const near = step > 0 ? this.text.slice(from) : this.text.slice(0, from);
    const spaces = near.length - (step > 0 ? near.trimStart() : near.trimEnd()).length;
    const beyond = from + step * spaces;
    const letters = step > 0 ? near.slice(spaces, spaces + 40) : near.slice(0, beyond).slice(-40);
    const letter = Array.from(LETTERS.segment(letters), (l) => l.segment).at(step > 0 ? 0 : -1);
    const next = { ...range, [side]: this.outside(beyond + step * (letter?.length ?? 0), step) };
    return (letter && next.start < next.end && this.trim(next)) || range;
  }

  /** Every other place with the same words: whole words, and the same capitals. */
  same(range: Range): Range[] {
    const words = this.slice(range);
    const [first, last] = [[...words][0], [...words].at(-1)];
    const found: Range[] = [];
    for (
      let start = this.text.indexOf(words);
      start >= 0 && words;
      start = this.text.indexOf(words, start + 1)
    ) {
      const end = start + words.length;
      const before = this.text.slice(Math.max(0, start - 2), start);
      const after = this.text.codePointAt(end);
      if (this.given && !this.isWhole({ start, end })) continue;
      if (inWord(first) && inWord([...before].at(-1))) continue;
      if (inWord(last) && after !== undefined && inWord(String.fromCodePoint(after))) continue;
      if (start !== range.start) found.push({ start, end });
    }
    return found;
  }

  private isWhole({ start, end }: Range): boolean {
    return this.tokenAt(start)?.start === start && this.tokenAt(end - 1)?.end === end;
  }

  private found: { query: string; ranges: Range[] } = { query: "", ranges: [] };

  find(query: string): Range[] {
    if (query === this.found.query) return this.found.ranges;
    const pattern = new RegExp(query.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"), "giu");
    const ranges = Array.from(this.text.matchAll(pattern), (m) => ({
      start: m.index,
      end: m.index + m[0].length,
    }));
    this.found = { query, ranges };
    return ranges;
  }

  /** Whether the paragraph at this place is written from right to left. */
  isRtl(unit: number): boolean {
    const start = this.text.lastIndexOf("\n", unit - 1) + 1;
    const first = /\p{L}/u.exec(this.text.slice(start, start + 1000))?.[0];
    return !!first && RIGHT_TO_LEFT.test(first);
  }
}

/** Not when a sign is written in another way, such as & as &amp;. */
const isSplit = ({ from, to, text }: Place): boolean => to - from === text.length;

/** How many items at the start of a sorted list pass a test. */
function countUntil(list: readonly number[], test: (value: number, index: number) => boolean) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (test(list[middle]!, middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Cuts a text at line ends, and very long lines after a sentence or a word. */
function cut(text: string): number[] {
  const starts = [0];
  for (let at = 0; at < text.length; ) {
    let end = text.indexOf("\n", at + BLOCK) + 1 || text.length;
    if (end - at > LONGEST) {
      const line = text.lastIndexOf("\n", at + LONGEST) + 1;
      end = line > at ? line : at + cutLine(text.slice(at, at + LONGEST));
    }
    starts.push(end);
    at = end;
  }
  if (starts.length === 1) starts.push(0);
  return starts;
}

function cutLine(line: string): number {
  const sentence = Array.from(line.matchAll(/[.!?。！？]["”’)]*\s+|[。！？]/gu)).at(-1);
  if (sentence && sentence.index > BLOCK) return sentence.index + sentence[0].length;
  const space = Array.from(line.matchAll(/\s+/gu)).at(-1);
  if (space && space.index > BLOCK) return space.index + space[0].length;
  const letters = Array.from(LETTERS.segment(line));
  return letters.at(-1)!.index;
}

/** Gives ranges that share words different lanes, so their lines do not cover each other. */
export function lanes(sorted: readonly Range[]): number[] {
  const ends: number[] = [];
  return sorted.map(({ start, end }) => {
    const free = ends.findIndex((e) => e <= start);
    const lane = free < 0 ? ends.length : free;
    ends[lane] = end;
    return lane;
  });
}

/** The text of an item with the words it brings along. */
export function passageOf(content: Record<string, unknown> | null): Passage {
  const { text, words } = (content ?? {}) as { text?: unknown; words?: [number, number][] };
  return new Passage(typeof text === "string" ? text : "", words);
}
