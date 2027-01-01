/**
 * Where the words of a page are.
 *
 * PDF.js only tells where whole runs of text start and end, which is too coarse for boxes around
 * single words. The drawing commands of a page hold the width of every glyph, so this follows
 * the text through them the way a renderer does.
 */
import { type Bounds, overlaps, type Point, round, union } from "../canvas/geometry";

export interface Word {
  readonly text: string;
  readonly box: Bounds;
  /** It follows the word before it without a space, as in Chinese and Japanese. */
  readonly joined: boolean;
  /** Which way it reads: 0 to the right, 1 down, 2 to the left, 3 up. */
  readonly turn: number;
}

export interface Commands {
  fnArray: number[];
  argsArray: unknown[];
}
export interface Font {
  vertical?: boolean;
  ascent?: number;
  descent?: number;
  fontMatrix?: number[];
  isType3Font?: boolean;
  defaultVMetrics?: number[];
}
interface Glyph {
  width: number;
  unicode: string;
  isSpace?: boolean;
  vmetric?: number[];
}
export type Matrix = readonly [number, number, number, number, number, number];
export type Ops = Record<string, number>;

export const times = (m: Matrix, n: readonly number[]): Matrix => [
  m[0] * n[0]! + m[2] * n[1]!,
  m[1] * n[0]! + m[3] * n[1]!,
  m[0] * n[2]! + m[2] * n[3]!,
  m[1] * n[2]! + m[3] * n[3]!,
  m[0] * n[4]! + m[2] * n[5]! + m[4],
  m[1] * n[4]! + m[3] * n[5]! + m[5],
];
export const at = (m: Matrix, x: number, y: number): Point => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

const START = {
  matrix: [1, 0, 0, 1, 0, 0] as Matrix,
  text: [1, 0, 0, 1, 0, 0] as Matrix,
  x: 0,
  y: 0,
  lineX: 0,
  lineY: 0,
  leading: 0,
  charSpacing: 0,
  wordSpacing: 0,
  stretch: 1,
  rise: 0,
  font: null as Font | null,
  size: 0,
  direction: 1,
};

/** Reads the words of a page from its drawing commands. `page` turns PDF space into points. */
export function readWords(
  { fnArray, argsArray }: Commands,
  ops: Ops,
  fontOf: (name: string) => Font | null,
  page: Matrix,
  [width, height]: readonly [number, number],
): Word[] {
  const collect = new Collector();
  let now = { ...START, matrix: page };
  const kept: (typeof now)[] = [];

  const move = (x: number, y: number) => {
    now.x = now.lineX += x;
    now.y = now.lineY += y;
  };
  const choose = (font: string, size: number) =>
    Object.assign(now, {
      font: fontOf(font),
      size: Math.abs(size),
      direction: size < 0 ? -1 : 1,
    });
  const show = (glyphs: (Glyph | number)[]) => {
    const { font, size, direction, charSpacing, wordSpacing, rise } = now;
    if (!font || !size) return;
    const stretch = now.stretch * direction;
    const unit = size * (font.fontMatrix?.[0] ?? 0.001);
    const { up, down } = heightOf(font);
    const matrix = times(now.matrix, now.text);
    let pen = 0;
    for (const glyph of glyphs) {
      if (typeof glyph === "number") {
        pen += ((font.vertical ? 1 : -1) * glyph * size) / 1000;
        continue;
      }
      const spacing = ((glyph.isSpace ? wordSpacing : 0) + charSpacing) * direction;
      if (font.vertical) {
        const metric = glyph.vmetric ?? font.defaultVMetrics ?? [-1000, 500, 880];
        const long = -metric[0]! * unit;
        const y = now.y - pen;
        const half = size / 2;
        const corners = [
          at(matrix, now.x - half, y),
          at(matrix, now.x + half, y),
          at(matrix, now.x + half, y - long),
          at(matrix, now.x - half, y - long),
        ];
        pen += long - spacing;
        const next = at(matrix, now.x, now.y - pen);
        collect.add(glyph.unicode, corners, at(matrix, now.x, y), next);
      } else {
        const wide = glyph.width * unit;
        const from = now.x + pen * stretch;
        const to = from + wide * stretch;
        const base = now.y + rise;
        const corners = [
          at(matrix, from, base + up * size),
          at(matrix, to, base + up * size),
          at(matrix, to, base - down * size),
          at(matrix, from, base - down * size),
        ];
        pen += wide + spacing;
        // Some programs reach the next column of a table with a very wide space after a letter.
        const end = Math.abs(spacing) > size / 2 ? to : now.x + pen * stretch;
        const next = at(matrix, end, base);
        collect.add(glyph.unicode, corners, at(matrix, from, base), next);
      }
    }
    if (font.vertical) now.y -= pen;
    else now.x += pen * stretch;
  };

  for (let i = 0; i < fnArray.length; i++) {
    const args = (argsArray[i] ?? []) as never[];
    switch (fnArray[i]) {
      case ops.save:
      case ops.beginGroup:
        kept.push({ ...now });
        break;
      case ops.restore:
      case ops.endGroup:
      case ops.paintFormXObjectEnd:
      case ops.endAnnotation:
        now = kept.pop() ?? now;
        break;
      case ops.transform:
        now.matrix = times(now.matrix, args);
        break;
      case ops.paintFormXObjectBegin:
        kept.push({ ...now });
        if (args[0]) now.matrix = times(now.matrix, args[0]);
        break;
      case ops.beginAnnotation:
        kept.push({ ...now });
        now = { ...START, matrix: times(times(page, args[2]!), args[3]!) };
        break;
      case ops.beginText:
        Object.assign(now, { text: START.text, x: 0, y: 0, lineX: 0, lineY: 0 });
        break;
      case ops.setTextMatrix:
        Object.assign(now, { text: args[0], x: 0, y: 0, lineX: 0, lineY: 0 });
        break;
      case ops.setCharSpacing:
        now.charSpacing = args[0]!;
        break;
      case ops.setWordSpacing:
        now.wordSpacing = args[0]!;
        break;
      case ops.setHScale:
        now.stretch = args[0]! / 100;
        break;
      case ops.setLeading:
        now.leading = -args[0]!;
        break;
      case ops.setTextRise:
        now.rise = args[0]!;
        break;
      case ops.setFont:
        choose(args[0]!, args[1]!);
        break;
      case ops.setGState:
        for (const [key, value] of args[0]! as [string, [string, number]][])
          if (key === "Font") choose(...value);
        break;
      case ops.moveText:
        move(args[0]!, args[1]!);
        break;
      case ops.setLeadingMoveText:
        now.leading = args[1]!;
        move(args[0]!, args[1]!);
        break;
      case ops.nextLine:
        move(0, now.leading);
        break;
      case ops.showText:
        show(args[0]!);
        break;
    }
  }
  const sheet = { x0: 0, y0: 0, x1: width, y1: height };
  return collect.done().filter((w) => overlaps(w.box, sheet));
}

/**
 * How far a font reaches above and below the line it stands on, as a share of its size. It is what
 * the font says, as in other programs that read a PDF, unless that cannot be: some say 0.
 */
function heightOf({ ascent = 0, descent = 0, isType3Font }: Font): { up: number; down: number } {
  const down = Math.abs(descent);
  if (isType3Font || ascent < 0.4 || ascent > 1.3) return { up: 0.76, down: 0.22 };
  return { up: Math.max(ascent, 0.66), down: down > 0.1 && down < 0.6 ? down : 0.22 };
}

const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u3000-\u303f\uff00-\uffef]/u;
const RIGHT_TO_LEFT = /[\p{sc=Hebrew}\p{sc=Arabic}]/u;

/** Joins glyphs that touch into words. */
class Collector {
  private readonly words: Word[] = [];
  private readonly last = new Map<string, Bounds>();
  private open: { text: string; box: Bounds; joined: boolean; turn: number } | null = null;
  private end: Point = [0, 0];
  private way: Point = [1, 0];
  /** Nothing but a change of script came between this word and the one before. */
  private touching = false;

  /** Adds a glyph that stands at one point, when the next one is expected at another. */
  add(text: string, corners: Point[], from: Point, to: Point): void {
    const long = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (!text.trim()) {
      this.close();
      this.touching = false;
      return;
    }
    const tall = Math.hypot(corners[0]![0] - corners[3]![0], corners[0]![1] - corners[3]![1]);
    const way: Point = long ? [(to[0] - from[0]) / long, (to[1] - from[1]) / long] : this.way;
    const [dx, dy] = [from[0] - this.end[0], from[1] - this.end[1]];
    const along = dx * way[0] + dy * way[1];
    const aside = Math.abs(dy * way[0] - dx * way[1]);
    const straight = way[0] * this.way[0] + way[1] * this.way[1] > 0.99;
    const near = straight && Math.abs(along) < tall * 0.15 && aside < tall * 0.4;
    if (!near) {
      this.close();
      this.touching = false;
    } else if (CJK.test(text) || (this.open && CJK.test(this.open.text))) this.close();
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const box = {
      x0: Math.min(...xs),
      y0: Math.min(...ys),
      x1: Math.max(...xs),
      y1: Math.max(...ys),
    };
    if (this.open) {
      this.open.text += text;
      this.open.box = union(this.open.box, box);
    } else {
      const turn = (Math.round(Math.atan2(way[1], way[0]) / (Math.PI / 2)) + 4) % 4;
      this.open = { text, box, joined: this.touching, turn };
    }
    this.end = to;
    this.way = way;
    this.touching = true;
  }

  private close(): void {
    const word = this.open;
    this.open = null;
    if (!word) return;
    const { x0, y0, x1, y1 } = word.box;
    const box = { x0: round(x0), y0: round(y0), x1: round(x1), y1: round(y1) };
    // Some programs print bold text by drawing it twice, a little aside.
    const twin = this.last.get(word.text);
    const slack = (y1 - y0) * 0.15;
    if (twin && Math.abs(twin.x0 - x0) < slack && Math.abs(twin.y0 - y0) < slack) return;
    this.last.set(word.text, box);
    // Hebrew and Arabic are drawn from left to right like everything else.
    const text = RIGHT_TO_LEFT.test(word.text) ? [...word.text].reverse().join("") : word.text;
    this.words.push({ ...word, text: text.normalize("NFKC"), box });
  }

  done(): Word[] {
    this.close();
    return this.words;
  }
}

/** Sorts things into lines from top to bottom, and each line from left to right. */
export function inLines<T>(things: Iterable<T>, boxOf: (thing: T) => Bounds): T[][] {
  const sorted = Array.from(things, (thing) => ({ thing, box: boxOf(thing) })).sort(
    (a, b) => a.box.y0 + a.box.y1 - b.box.y0 - b.box.y1,
  );
  const lines: { y0: number; y1: number; all: typeof sorted }[] = [];
  for (const entry of sorted) {
    const { y0, y1 } = entry.box;
    const line = lines.at(-1);
    const shared = line ? Math.min(y1, line.y1) - Math.max(y0, line.y0) : 0;
    if (line && shared > Math.min(y1 - y0, line.y1 - line.y0) / 2) line.all.push(entry);
    else lines.push({ y0, y1, all: [entry] });
  }
  return lines.map(({ all }) => all.sort((a, b) => a.box.x0 - b.box.x0).map((e) => e.thing));
}

const TURNED: ((b: Bounds) => Bounds)[] = [
  (b) => b,
  ({ x0, y0, x1, y1 }) => ({ x0: y0, y0: -x1, x1: y1, y1: -x0 }),
  ({ x0, y0, x1, y1 }) => ({ x0: -x1, y0: -y1, x1: -x0, y1: -y0 }),
  ({ x0, y0, x1, y1 }) => ({ x0: -y1, y0: x0, x1: -y0, y1: x1 }),
];

/** What words say, in reading order, with a new line where the page has one. */
export function textOf(words: readonly Word[]): string {
  if (!words.length) return "";
  const before = new Map(words.map((w, i) => [w, words[i - 1]]));
  const counts = [0, 0, 0, 0];
  for (const { turn } of words) counts[turn]! += 1;
  const turn = TURNED[counts.indexOf(Math.max(...counts))]!;
  return inLines(words, (w) => turn(w.box))
    .map((line) => {
      const letters = line.map((w) => w.text).join("");
      const flipped = RIGHT_TO_LEFT.test(letters) && !/\p{sc=Latin}/u.test(letters);
      const order = flipped ? line.toReversed() : line;
      return order
        .map((w, i) => (i && !(w.joined && before.get(w) === order[i - 1]) ? ` ${w.text}` : w.text))
        .join("");
    })
    .join("\n");
}

/**
 * Words as a value on their own, without the mark that ends their part of a sentence. A full stop
 * goes only after a word in small letters, because "Inc." has its own.
 */
export const asValue = (text: string): string =>
  text.replace(/[\s,;:]+$/, "").replace(/(?<![\p{L}\p{N}])(\p{Ll}{3,})\.$/u, "$1");

export const middleOf = ({ x0, y0, x1, y1 }: Bounds): Point => [(x0 + x1) / 2, (y0 + y1) / 2];

const plain = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** A page as one line of plain text, and where in it each word starts. */
const indexes = new WeakMap<readonly Word[], { all: string; starts: number[] }>();

function indexOf(words: readonly Word[]) {
  let index = indexes.get(words);
  if (!index) {
    const starts: number[] = [];
    let all = "";
    for (const word of words) {
      if (all && !word.joined) all += " ";
      starts.push(all.length);
      all += plain(word.text);
    }
    index = { all, starts };
    indexes.set(words, index);
  }
  return index;
}

/** Everywhere a page says something: the words of each place, in the order of the page. */
export function search(words: readonly Word[], what: string): Word[][] {
  const wanted = plain(what);
  if (!wanted) return [];
  const { all, starts } = indexOf(words);
  const found: Word[][] = [];
  let word = 0;
  for (let i = all.indexOf(wanted); i >= 0; i = all.indexOf(wanted, i + wanted.length)) {
    while (word + 1 < starts.length && starts[word + 1]! <= i) word += 1;
    let last = word;
    while (last + 1 < starts.length && starts[last + 1]! < i + wanted.length) last += 1;
    found.push(words.slice(word, last + 1));
  }
  return found;
}
