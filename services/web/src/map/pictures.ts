/**
 * Points as pictures, and texts as cards of their first words: loaded when they are needed, made
 * once, and kept. gallery.ts says which there are and where; here they come, go and move there.
 */
import type { Point, Size } from "./camera";
import type { Colors } from "./colors";
import { scattered } from "./places";

/** What a point looks like: the address of its picture, or its first words. */
export type Look = string | { readonly words: string };
/** Null when there is nothing to show, and undefined when nobody knows yet. */
export type LookOf = (n: number) => Look | null | undefined;

/** Pixels of a picture that is kept, for the one under the pointer. */
const SHARP = 108;
/** So many are kept for when people come back to them, or as many as there are on the map. */
const KEPT = 450;
/** Corners, as a share of the shorter side. */
const ROUND = 0.17;
/** They appear and go in this many ms, and get to another place in about as many. */
const FADE = 180;
const MOVE = 90;
/** How bright those are that step back. */
const DIM = 0.16;
/** How large the one under the pointer gets: at least so many pixels wide, or so much larger. */
const FRONT = 48;
const FRONT_MORE = 1.2;

export interface Placed {
  readonly n: number;
  /** On the map. */
  readonly place: Point;
  readonly marked: boolean;
  readonly selected: boolean;
  readonly faded: boolean;
  /** Of its frame, or null for none. */
  readonly color: string | null;
}

interface OnMap {
  now: Placed;
  /** On its way from the place of its point to the one it has here. */
  place: Point;
  /** Where it was on the map before this one, until it has come from there. */
  from?: Point;
  alpha: number;
  light: number;
  /** From 0 to 1 as it comes forward. */
  front: number;
  going: boolean;
}

export class Pictures {
  /** Those on the map, including those that are fading out. */
  readonly onMap = new Map<number, OnMap>();
  size: Size = { width: 0, height: 0 };
  /** The last used are at the end. A picture that cannot be shown is null. */
  private readonly loaded = new Map<number, HTMLCanvasElement | null>();
  private readonly asked = new Set<number>();
  private open = true;

  constructor(
    private readonly lookOf: LookOf,
    private readonly ask: (points: number[]) => void,
    private readonly redraw: () => void,
  ) {}

  destroy(): void {
    this.open = false;
  }

  /** The numbers mean other points now, or cards have other colors. */
  forget(): void {
    this.onMap.clear();
    this.loaded.clear();
    this.asked.clear();
  }

  /** Another map takes the place of this one. The pictures of what is on both go along. */
  cross(origins: Int32Array): void {
    const now = new Map<number, number>();
    origins.forEach((old, n) => {
      if (old >= 0) now.set(old, n);
    });
    const [there, loaded] = [[...this.onMap], [...this.loaded]];
    this.forget();
    // What is not on the new map fades where it is, under a number that no point has.
    const numberOf = (old: number) => now.get(old) ?? -1 - old;
    for (const [old, image] of loaded) this.loaded.set(numberOf(old), image);
    for (const [old, picture] of there) {
      if (old < 0) continue;
      const n = numberOf(old);
      const gone = { going: picture.going || n < 0, from: picture.place };
      this.onMap.set(n, { ...picture, ...gone, now: { ...picture.now, n } });
    }
  }

  /**
   * Takes over which points are pictures now, and gets the pictures that are missing.
   *
   * @param homeOf Where on the map a point is.
   * @param write Makes a card.
   * @param load Whether to get them now. Otherwise the answer says whether some are missing.
   */
  place(
    chosen: readonly Placed[],
    homeOf: (n: number) => Point,
    write: (words: string) => HTMLCanvasElement,
    load: boolean,
  ): boolean {
    const now = new Set<number>();
    const unknown: number[] = [];
    let missing = false;
    for (const placed of chosen) {
      const { n } = placed;
      now.add(n);
      const there = this.onMap.get(n);
      const image = this.loaded.get(n);
      if (there) Object.assign(there, { now: placed, going: false });
      else if (image?.width) {
        const light = placed.faded ? DIM : 1;
        const place = homeOf(n);
        this.onMap.set(n, { now: placed, place, alpha: 0, light, front: 0, going: false });
      }
      if (image) {
        this.loaded.delete(n);
        this.loaded.set(n, image);
      }
      if (this.loaded.has(n)) continue;
      const look = this.lookOf(n);
      if (look === null || (look === undefined && this.asked.has(n))) continue;
      if (!load) missing = true;
      else if (look === undefined) {
        this.asked.add(n);
        unknown.push(n);
      } else if (typeof look === "string") this.load(n, look);
      else {
        this.loaded.set(n, write(look.words));
        missing = true;
      }
    }
    for (const [n, there] of this.onMap) if (!now.has(n)) there.going = true;
    for (const n of this.loaded.keys()) {
      if (this.loaded.size <= KEPT) break;
      if (!now.has(n) && !this.onMap.has(n)) this.loaded.delete(n);
    }
    if (unknown.length) this.ask(unknown);
    return missing;
  }

  private load(n: number, address: string): void {
    const cutOut = document.createElement("canvas");
    cutOut.width = 0;
    this.loaded.set(n, cutOut);
    const image = new Image();
    image.src = address;
    image.decode().then(
      () => {
        cut(image, cutOut, Math.max(SHARP, this.size.width * FRONT_MORE));
        if (this.open) this.redraw();
      },
      () => {
        // It may have another number by now, on another map.
        for (const [now, image] of this.loaded) if (image === cutOut) this.loaded.set(now, null);
        if (this.open) this.redraw();
      },
    );
  }

  /**
   * Moves them on by some ms. Returns whether some are still on their way.
   *
   * @param along While they come from another map: how far each is.
   */
  step(
    passed: number,
    still: boolean,
    hovered: number | null,
    along: ((n: number) => number) | null,
  ): boolean {
    let changing = false;
    const change = still ? 1 : passed / FADE;
    const share = still ? 1 : 1 - Math.exp(-passed / MOVE);
    const near = (from: number, to: number, enough: number) => {
      if (Math.abs(to - from) < enough) return to;
      changing = true;
      return from + (to - from) * share;
    };
    for (const [n, there] of this.onMap) {
      const { now, going, place } = there;
      there.alpha = Math.min(1, there.alpha + (going ? -change : change));
      if (there.alpha <= 0 || !this.loaded.get(n)) {
        this.onMap.delete(n);
        changing = true;
        continue;
      }
      if (going || there.alpha < 1) changing = true;
      there.light = near(there.light, now.faded ? DIM : 1, 0.01);
      there.front = near(there.front, n === hovered && !going ? 1 : 0, 0.01);
      if (there.from && along && !going) {
        const [[x, y], t] = [there.from, along(n)];
        there.place = [x + (now.place[0] - x) * t, y + (now.place[1] - y) * t];
        changing = true;
        continue;
      }
      there.from = undefined;
      const enough = 1e-6;
      there.place = [near(place[0], now.place[0], enough), near(place[1], now.place[1], enough)];
    }
    return changing;
  }

  /** The points that are pictures and need no dot below them. */
  get instead(): Set<number> {
    const points = new Set<number>();
    for (const [n, { going }] of this.onMap) if (!going) points.add(n);
    return points;
  }

  /** How large one is, in pixels of the window: now, or with another share of the way to the front. */
  sizeOf(n: number, front = this.onMap.get(n)?.front ?? 0): Size {
    const { width, height } = this.size;
    const more = Math.max(FRONT_MORE, Math.min(FRONT / width, 2));
    const by = 1 + (more - 1) * front;
    return { width: width * by, height: height * by };
  }

  /** Draws the pictures, or only those that have come forward. */
  draw(
    ctx: CanvasRenderingContext2D,
    toScreen: (place: Point) => Point,
    colors: Colors,
    front: boolean,
  ): void {
    // The order never changes, so that two that touch while they move do not flicker.
    const all = [...this.onMap]
      .filter(([, there]) => there.front > 0 === front)
      .sort(([a, at], [b, bt]) => at.front - bt.front || scattered(a) - scattered(b));
    for (const [n, there] of all) {
      const { now, alpha, light, place } = there;
      const [x, y] = toScreen(place);
      const { width, height } = this.sizeOf(n);
      const grown = 0.6 + 0.4 * alpha;
      const [w, h] = [width * grown, height * grown];
      const round = Math.min(w, h) * ROUND;
      ctx.globalAlpha = alpha * light;
      const box = (color: string, by: number) => {
        ctx.beginPath();
        ctx.roundRect(x - w / 2 - by, y - h / 2 - by, w + 2 * by, h + 2 * by, round + by);
        ctx.fillStyle = color;
        ctx.fill();
      };
      if (front) {
        ctx.shadowColor = `rgb(0 0 0 / ${0.45 * there.front})`;
        ctx.shadowBlur = 22;
        ctx.shadowOffsetY = 6;
      }
      // What somebody has chosen stands in a ring, apart from the color that it has anyway.
      if (now.selected) box(colors.accent, 4.5);
      if (now.selected) box(colors.map, 2.5);
      if (front) box(colors.ink, 2.5);
      else if (now.marked) box(colors.need, 2.5);
      else if (now.color) box(now.color, Math.max(1, Math.min(1.75, w * 0.03)));
      ctx.shadowColor = "transparent";
      ctx.drawImage(this.loaded.get(n)!, x - w / 2, y - h / 2, w, h);
    }
    ctx.globalAlpha = 1;
  }

  /** The one at a place of the window, and of several the one in front. */
  at([x, y]: Point, toScreen: (place: Point) => Point): number | null {
    let found: number | null = null;
    for (const [n, { place, going, front }] of this.onMap) {
      if (going || (found !== null && !front)) continue;
      const [px, py] = toScreen(place);
      const { width, height } = this.sizeOf(n);
      if (Math.abs(px - x) <= width / 2 && Math.abs(py - y) <= height / 2) found = n;
    }
    return found;
  }
}

/** The middle of a picture as a square with round corners. */
function cut(image: HTMLImageElement, into: HTMLCanvasElement, pixels: number): void {
  const sharp = pixels * Math.min(2, window.devicePixelRatio || 1);
  into.width = sharp;
  into.height = sharp;
  const ctx = into.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.beginPath();
  ctx.roundRect(0, 0, sharp, sharp, sharp * ROUND);
  ctx.clip();
  const { naturalWidth: width, naturalHeight: height } = image;
  const side = Math.min(width, height);
  ctx.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, sharp, sharp);
}

const LETTERS = 11.5;
const LINE = 15;
const PADDING = 9;

/** A small sheet with the first words of a text, as many as fit into its lines. */
export function writeCard(
  words: string,
  { width, height }: Size,
  family: string,
  colors: Colors,
): HTMLCanvasElement {
  // The one under the pointer is a little larger, and should be sharp then as well.
  const sharp = FRONT_MORE * Math.max(1.5, window.devicePixelRatio || 1);
  const card = document.createElement("canvas");
  card.width = Math.round(width * sharp);
  card.height = Math.round(height * sharp);
  const ctx = card.getContext("2d")!;
  ctx.scale(card.width / width, card.height / height);
  ctx.beginPath();
  ctx.roundRect(0, 0, width, height, height * ROUND);
  ctx.fillStyle = colors.sheet;
  ctx.fill();
  ctx.font = `500 ${LETTERS}px ${family}`;
  ctx.fillStyle = colors.ink;
  ctx.textBaseline = "middle";
  const isRight = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(words);
  ctx.direction = isRight ? "rtl" : "ltr";
  ctx.textAlign = "start";
  const most = Math.floor((height - PADDING) / LINE);
  const lines = linesOf(words, width - 2 * PADDING, most, (text) => ctx.measureText(text).width);
  const top = (height - lines.length * LINE) / 2;
  lines.forEach((line, i) => {
    ctx.fillText(line, isRight ? width - PADDING : PADDING, top + (i + 0.5) * LINE + 0.5);
  });
  return card;
}

/** The first lines of a text, broken between words where it has any, and "…" where more follows. */
export function linesOf(
  text: string,
  width: number,
  most: number,
  measure: (text: string) => number,
): string[] {
  // No line has more letters than this, so a long text is not looked at to its end.
  const start = text.slice(0, 400).replace(/\s+/g, " ").trim();
  const parts = [...new Intl.Segmenter(undefined, { granularity: "word" }).segment(start)].map(
    ({ segment }) => segment,
  );
  const lines: string[] = [];
  let line = "";
  const cut = (long: string) => {
    let short = long;
    while (short && measure(`${short}…`) > width) short = short.slice(0, -1);
    return `${short.trimEnd()}…`;
  };
  for (const part of parts) {
    if (measure(line + part.trimEnd()) <= width) {
      line += part;
      continue;
    }
    if (lines.length === most - 1) return [...lines, cut(line + part)];
    // Punctuation stays with the word before it, and a word longer than a line is cut.
    if (line.trim()) lines.push(line.trimEnd());
    line = part.trimStart();
    if (measure(line) > width) line = cut(line);
  }
  return line.trim() ? [...lines, line.trimEnd()] : lines;
}
