/**
 * The pages of a PDF as pictures and as words.
 *
 * Only pages that somebody asked for with `want` are drawn, the most important first, and only
 * the last few are kept. A page is drawn whole up to a certain size; closer than that, the part
 * in sight is drawn again on its own, so it is sharp at every zoom.
 */
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { prepare, prepared } from "../ahead";
import { type Bounds, within } from "../canvas/geometry";
import type { Workspace } from "../types";
import { openPdf, pdfjs } from "./pdf";
import { readRuled } from "./ruled";
import { type Turns, turnBounds, turnWords } from "./turn";
import { type Font, readWords, type Word } from "./words";

export interface Picture {
  canvas: HTMLCanvasElement;
  /** Pixels per point. */
  scale: number;
  /** The part of the page it shows, in points. */
  part: Bounds;
}

/** What should be drawn, the most important page first. */
export interface Wish {
  /** Pixels per point. */
  scale: number;
  /** Pages in sight, and which part of them is. */
  seen: { page: number; part: Bounds }[];
  /** Pages people may go to next. */
  near: number[];
  thumbs: number[];
}

interface Job {
  key: string;
  page: number;
  scale: number;
  part: Bounds;
  keep: (picture: Picture) => void;
}

const LARGEST = 6_000_000; // pixels of a page that is drawn whole
const KEPT = 7; // pages
const KEPT_THUMBS = 120;
export const THUMB = 168; // pixels of the longer side

/** A word that a model found on a scan, in points: see page_words.py. */
export type FoundWord = [
  x: number,
  y: number,
  width: number,
  height: number,
  text: string,
  joined: boolean,
  turn: number,
];

interface Opening {
  pages: Promise<Pages>;
  close: () => void;
}
type ItemSize = Workspace["item"];
const LETTER = [612, 792] as const;

/** The size to expect of a page before the document is open. */
export const usualSize = ({
  width,
  height,
}: Pick<ItemSize, "width" | "height">): readonly [number, number] =>
  width && height ? [width, height] : LETTER;

export type Change = "size" | "picture" | "thumb" | "words";

export class Pages {
  /** Width and height in points. Pages that were not measured yet have those of the first. */
  readonly sizes: (readonly [number, number])[];
  /** What is wrong with pages that cannot be shown. */
  readonly broken = new Map<number, string>();
  /** Sizes, pictures and words are those of the pages as they are turned. */
  turns: Turns = {};

  private readonly whole = new Map<number, Picture>();
  private readonly sharp = new Map<number, Picture>();
  private readonly thumbs = new Map<number, Picture>();
  private readonly words = new Map<number, Promise<void>>();
  private readonly read = new Map<number, Word[]>();
  private readonly lines = new Map<number, Bounds[]>();
  private readonly listeners = new Set<(change: Change, page: number) => void>();
  private wish: Wish = { scale: 1, seen: [], near: [], thumbs: [] };
  private running: { key: string; cancel: () => void } | null = null;
  private closed = false;

  private constructor(
    private readonly pdf: PDFDocumentProxy,
    first: readonly [number, number],
    count: number,
    private readonly shut: () => void,
    /** Where the words are that a model found on pages without text. */
    private readonly layerUrl: string | null | undefined,
  ) {
    this.sizes = Array(count).fill(first);
    void this.measure();
  }

  /**
   * Opens a document.
   *
   * @param usual The size to expect when the first page is damaged.
   * @param count How many pages the server found. PDF.js may stop at a damaged one.
   * @param layerUrl Where the words are that a model found on scanned pages.
   */
  static open(
    url: string,
    usual: readonly [number, number],
    count: number,
    layerUrl?: string | null,
  ): Opening {
    const ready = prepared<Opening>("document", url);
    if (ready) return ready;
    return Pages.start(url, usual, count, layerUrl);
  }

  /** Opens the document that comes next, and draws its first page. */
  static prepare(
    url: string,
    item: Pick<ItemSize, "width" | "height" | "page_count" | "words_url">,
  ): void {
    prepare(
      "document",
      url,
      () => {
        const opening = Pages.start(url, usualSize(item), item.page_count ?? 1, item.words_url);
        opening.pages.then(
          (pages) => {
            const [x1, y1] = pages.sizes[0]!;
            const seen = [{ page: 0, part: { x0: 0, y0: 0, x1, y1 } }];
            pages.want({ scale: Pages.scale, seen, near: [], thumbs: [] });
            void pages.wordsOf(0);
          },
          () => {}, // whoever opens it hears about it
        );
        return opening;
      },
      ({ pages, close }) =>
        pages.then(
          (pages) => pages.close(),
          () => close(),
        ),
    );
  }
  /** What people looked at last, because they look at the next document in the same way. */
  private static scale = 2;

  private static start(
    url: string,
    usual: readonly [number, number],
    count: number,
    layerUrl: string | null | undefined,
  ): Opening {
    const { ready, close } = openPdf(url);
    return {
      pages: ready.then(async (pdf) => {
        const size = await pdf.getPage(1).then(sizeOf, () => usual);
        return new Pages(pdf, size, Math.max(pdf.numPages, count), close, layerUrl);
      }),
      close,
    };
  }

  close(): void {
    this.closed = true;
    this.running?.cancel();
    for (const kept of [this.whole, this.sharp, this.thumbs])
      for (const page of [...kept.keys()]) forget(kept, page);
    this.shut();
  }

  get count(): number {
    return this.sizes.length;
  }

  onChange(listener: (change: Change, page: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private tell(change: Change, page: number): void {
    if (!this.closed) for (const listener of this.listeners) listener(change, page);
  }

  private async measure(): Promise<void> {
    let next = 0;
    const lane = async () => {
      while (next < this.count && !this.closed) {
        const page = next++;
        const proxy = await this.proxy(page);
        const size = proxy && sizeOf(proxy);
        if (size && (this.turns[page] ?? 0) % 2) size.reverse();
        const known = this.sizes[page]!;
        if (size && (size[0] !== known[0] || size[1] !== known[1])) {
          this.sizes[page] = size;
          this.tell("size", page);
        }
      }
    };
    await Promise.all([lane(), lane(), lane(), lane()]);
  }

  /** Turns a page clockwise by a quarter, with all that is known about it. */
  turn(page: number): void {
    const [width, height] = this.sizes[page]!;
    this.turns = { ...this.turns, [page]: ((this.turns[page] ?? 0) + 1) % 4 };
    this.sizes[page] = [height, width];
    this.running?.cancel();
    forget(this.sharp, page);
    for (const kept of [this.whole, this.thumbs]) {
      const picture = kept.get(page);
      if (picture) kept.set(page, turned(picture, height));
    }
    const words = this.read.get(page);
    if (words) this.read.set(page, turnWords(words, [width, height], 1));
    this.lines.set(
      page,
      this.ruled(page).map((line) => turnBounds(line, height)),
    );
    this.tell("size", page);
  }

  private async proxy(page: number): Promise<PDFPageProxy | null> {
    try {
      return await this.pdf.getPage(page + 1);
    } catch {
      this.breaks(page, "This page cannot be read, because the file is damaged");
      return null;
    }
  }

  private breaks(page: number, why: string): void {
    if (this.closed || this.broken.has(page)) return;
    this.broken.set(page, why);
    this.tell("picture", page);
    this.tell("thumb", page);
  }

  // --- Pictures ------------------------------------------------------------------------------

  /** The best pictures there are of a page: the later ones go on top. */
  pictures(page: number): Picture[] {
    const whole = this.whole.get(page) ?? this.thumbs.get(page);
    const sharp = this.sharp.get(page);
    const better = sharp && sharp.scale > (whole?.scale ?? 0);
    return [whole, better ? sharp : undefined].filter((p) => p !== undefined);
  }

  thumb(page: number): Picture | undefined {
    return this.thumbs.get(page);
  }

  want(wish: Wish): void {
    this.wish = wish;
    if (wish.seen.length) Pages.scale = wish.scale;
    for (const page of this.sharp.keys())
      if (!wish.seen.some((s) => s.page === page)) forget(this.sharp, page);
    if (this.running && !this.jobs().some((job) => job.key === this.running?.key))
      this.running.cancel();
    void this.work();
  }

  private jobs(): Job[] {
    const { scale, seen, near, thumbs } = this.wish;
    const jobs: Job[] = [];
    const add = (job: Job) => !this.broken.has(job.page) && jobs.push(job);
    const wholeOf = (page: number) => {
      const [width, height] = this.sizes[page]!;
      const fine = Math.min(scale, Math.sqrt(LARGEST / (width * height)));
      const has = this.whole.get(page);
      if (has && has.scale >= fine * 0.98) return;
      add({
        key: `whole ${page} ${fine}`,
        page,
        scale: fine,
        part: { x0: 0, y0: 0, x1: width, y1: height },
        keep: (picture) => {
          this.keep(this.whole, page, picture, KEPT);
          if (!this.thumbs.has(page)) {
            const small = shrink(picture, THUMB / Math.max(width, height));
            this.keep(this.thumbs, page, small, KEPT_THUMBS);
            this.tell("thumb", page);
          }
        },
      });
    };
    for (const { page, part } of seen) {
      wholeOf(page);
      const [width, height] = this.sizes[page]!;
      if (scale <= Math.sqrt(LARGEST / (width * height))) continue;
      const has = this.sharp.get(page);
      if (has && Math.abs(has.scale / scale - 1) < 0.02 && within(part, has.part)) continue;
      // A little more than what is in sight, for the next small move.
      const [mx, my] = [(part.x1 - part.x0) / 5, (part.y1 - part.y0) / 5];
      add({
        key: `sharp ${page} ${scale} ${Object.values(part)}`,
        page,
        scale,
        part: {
          x0: Math.max(0, part.x0 - mx),
          y0: Math.max(0, part.y0 - my),
          x1: Math.min(width, part.x1 + mx),
          y1: Math.min(height, part.y1 + my),
        },
        keep: (picture) => this.keep(this.sharp, page, picture, 3),
      });
    }
    for (const page of near) wholeOf(page);
    for (const page of thumbs) {
      if (this.thumbs.has(page)) continue;
      const [width, height] = this.sizes[page]!;
      add({
        key: `thumb ${page}`,
        page,
        scale: THUMB / Math.max(width, height),
        part: { x0: 0, y0: 0, x1: width, y1: height },
        keep: (picture) => {
          this.keep(this.thumbs, page, picture, KEPT_THUMBS);
          this.tell("thumb", page);
          if (!this.whole.has(page)) this.tidy(page);
        },
      });
    }
    return jobs;
  }

  private async work(): Promise<void> {
    if (this.running || this.closed) return;
    const job = this.jobs()[0];
    if (!job) return;
    let task: ReturnType<PDFPageProxy["render"]> | null = null;
    let off = false;
    this.running = {
      key: job.key,
      cancel: () => {
        off = true;
        task?.cancel();
      },
    };
    const proxy = await this.proxy(job.page);
    if (proxy && !off) {
      const { part, scale } = job;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round((part.x1 - part.x0) * scale));
      canvas.height = Math.max(1, Math.round((part.y1 - part.y0) * scale));
      const offset = { offsetX: -part.x0 * scale, offsetY: -part.y0 * scale };
      try {
        const rotation = proxy.rotate + 90 * (this.turns[job.page] ?? 0);
        const viewport = proxy.getViewport({ scale, rotation, ...offset });
        task = proxy.render({ canvas, viewport });
        await task.promise;
        if (!this.closed) job.keep({ canvas, scale, part });
        this.tell("picture", job.page);
      } catch (error) {
        canvas.width = 0;
        if (!(error instanceof pdfjs.RenderingCancelledException))
          this.breaks(job.page, "This page cannot be read, because the file is damaged");
      }
    }
    this.running = null;
    void this.work();
  }

  /** Adds a picture, and lets go of the oldest ones that nobody wants now. */
  private keep(kept: Map<number, Picture>, page: number, picture: Picture, most: number): void {
    forget(kept, page);
    kept.set(page, picture);
    for (const old of kept.keys()) {
      if (kept.size <= most) break;
      if (kept === this.thumbs ? this.wish.thumbs.includes(old) : this.wanted(old)) continue;
      forget(kept, old);
      this.tidy(old);
    }
  }

  private wanted(page: number): boolean {
    return this.wish.seen.some((s) => s.page === page) || this.wish.near.includes(page);
  }

  /** Frees what PDF.js remembers of a page: its commands and images. */
  private tidy(page: number): void {
    if (this.wanted(page) || this.closed) return;
    void this.pdf.getPage(page + 1).then((proxy) => proxy.cleanup());
  }

  // --- Words ---------------------------------------------------------------------------------

  /** The words of a page, or undefined when nobody asked for them yet. */
  known(page: number): Word[] | undefined {
    return this.read.get(page);
  }

  /** The straight lines that are drawn on a page, once its words are known. */
  ruled(page: number): readonly Bounds[] {
    return this.lines.get(page) ?? [];
  }

  /** Finds the words of a page: those in the file, or those that a model found on a scan. */
  wordsOf(page: number): Promise<void> {
    let words = this.words.get(page);
    if (!words) {
      words = this.findWords(page)
        .catch(() => [])
        .then((found) => {
          this.read.set(page, found);
          this.tell("words", page);
        });
      this.words.set(page, words);
    }
    return words;
  }

  /** Takes the words that a model found on a page just now. */
  async give(page: number, found: readonly FoundWord[]): Promise<void> {
    const words = await this.lying(page, found);
    this.words.set(page, Promise.resolve());
    this.read.set(page, words);
    this.tell("words", page);
  }

  private async lying(page: number, found: readonly FoundWord[]): Promise<Word[]> {
    const proxy = await this.proxy(page);
    const words = found.map(([x, y, w, h, text, joined, turn]) => ({
      text,
      box: { x0: x, y0: y, x1: x + w, y1: y + h },
      joined,
      turn,
    }));
    return proxy ? turnWords(words, sizeOf(proxy), this.turns[page] ?? 0) : words;
  }

  private layer: Promise<Record<string, FoundWord[]>> | null = null;

  /** The words that were found on a scan when it was added. */
  private async foundOn(page: number): Promise<Word[]> {
    if (!this.layerUrl) return [];
    this.layer ??= fetch(this.layerUrl).then((answer) => (answer.ok ? answer.json() : {}));
    return this.lying(page, (await this.layer)[page] ?? []);
  }

  private async findWords(page: number): Promise<Word[]> {
    const proxy = await this.proxy(page);
    if (!proxy || this.closed) return [];
    // The commands of a scan come with its picture, which is large. Look for text first.
    const [{ items }, notes] = await Promise.all([proxy.getTextContent(), proxy.getAnnotations()]);
    if (!items.length && !notes.some((n) => n.subtype === "Widget" || n.subtype === "FreeText"))
      return this.foundOn(page);
    const commands = await proxy.getOperatorList();
    const viewport = proxy.getViewport({ scale: 1 });
    const fonts = new Map<string, Font | null>();
    const named = commands.fnArray.flatMap((fn, i) =>
      fn === pdfjs.OPS.dependency ? (commands.argsArray[i] as string[]) : [],
    );
    await Promise.all(
      named
        .filter((name) => name.startsWith("g_") && !fonts.has(name))
        .map(
          (name) =>
            new Promise<void>((done) => {
              proxy.commonObjs.get(name, (font: Font) => {
                fonts.set(name, font);
                done();
              });
            }),
        ),
    );
    const words = readWords(
      commands,
      pdfjs.OPS,
      (name) => fonts.get(name) ?? null,
      viewport.transform as never,
      [viewport.width, viewport.height],
    );
    let lines = readRuled(commands, pdfjs.OPS, viewport.transform as never);
    const [width, height] = sizeOf(proxy);
    const quarters = this.turns[page] ?? 0;
    for (let i = 0; i < quarters; i++)
      lines = lines.map((line) => turnBounds(line, i % 2 ? width : height));
    this.lines.set(page, lines);
    if (!this.whole.has(page)) this.tidy(page);
    return turnWords(words, [width, height], quarters);
  }
}

const sizeOf = (proxy: PDFPageProxy): [number, number] => {
  const { width, height } = proxy.getViewport({ scale: 1 });
  return [width, height];
};

function forget(kept: Map<number, Picture>, page: number): void {
  const old = kept.get(page);
  if (old) old.canvas.width = 0; // gives its memory back at once
  kept.delete(page);
}

/** The same picture a quarter further, so that nobody waits until the page is drawn again. */
function turned({ canvas, scale, part }: Picture, height: number): Picture {
  const next = document.createElement("canvas");
  [next.width, next.height] = [canvas.height, canvas.width];
  const ctx = next.getContext("2d")!;
  ctx.translate(next.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(canvas, 0, 0);
  canvas.width = 0;
  return { canvas: next, scale, part: turnBounds(part, height) };
}

function shrink({ canvas, part, scale }: Picture, to: number): Picture {
  const small = document.createElement("canvas");
  small.width = Math.max(1, Math.round((canvas.width * to) / scale));
  small.height = Math.max(1, Math.round((canvas.height * to) / scale));
  const ctx = small.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, 0, 0, small.width, small.height);
  return { canvas: small, scale: to, part };
}
