/**
 * A picture larger than a browser can hold, of which only what is on the screen is loaded.
 *
 *     const levels = await Levels.open(item.levels_url);   // the whole picture, at a small size
 *     stage.setPicture(levels.paint, levels.width, levels.height);
 *     levels.onLoad = () => stage.redraw("picture");
 *
 * media/__init__.py on the server describes the file: the picture in squares, and again at half the
 * size, a quarter and so on. Each frame shows the squares that are as sharp as the screen. Where
 * one is still on its way, what is there already of the other sizes stands in for it.
 */
import type { View } from "./draw";
import { type Bounds, clamp } from "./geometry";
import type { StageSize } from "./stage";

interface Header {
  width: number;
  height: number;
  /** Pixels on each side of a square. */
  tile: number;
  /** How many sizes are in squares. The next one is the overview. */
  levels: number;
  /** The bytes of the overview. */
  overview: number;
}

interface Level {
  across: number;
  down: number;
  /** The number of its first square. */
  first: number;
}

const FIRST = 256 * 1024; // the index and the overview of most pictures
const UNIT = 16; // squares begin at a multiple of it
const AT_ONCE = 6; // requests; browsers do not make more to one server
const TOGETHER = 768 * 1024; // squares that lie side by side in the file come in one request
const SOFT = 1.15; // a square may be drawn this much larger than it is before the next size comes
const MEGABYTES = { computer: 420, phone: 140 }; // of unpacked squares
const BLANK = 0; // bytes of a square without any picture

async function bytesOf(url: string, from: number, to: number, signal?: AbortSignal) {
  const answer = await fetch(url, { headers: { Range: `bytes=${from}-${to - 1}` }, signal });
  if (answer.status !== 206) throw new Error(`error ${answer.status}`);
  return new Uint8Array(await answer.arrayBuffer());
}

const unpack = (bytes: Uint8Array<ArrayBuffer>) => createImageBitmap(new Blob([bytes]));

export class Levels {
  readonly width: number;
  readonly height: number;
  /** Something arrived that can be drawn. */
  onLoad: (() => void) | null = null;
  /** Gets a new address when the old one expired. */
  renew: (() => Promise<string | null>) | null = null;

  private readonly levels: Level[];
  /** The squares that are here. The one that was not used for the longest time is first. */
  private readonly ready = new Map<number, ImageBitmap>();
  private readonly loading = new Map<number, AbortController>();
  /** What to load next, the most urgent first. */
  private wanted: number[] = [];
  /** Squares that are cut out for a model. They are loaded wherever the view goes. */
  private readonly needed = new Map<number, ((square: ImageBitmap | null) => void)[]>();
  private readonly room: number;
  private failures = 0;
  private closed = false;

  private constructor(
    private url: string,
    readonly header: Header,
    private readonly index: Uint32Array,
    /** Where the squares begin in the file. */
    private readonly base: number,
    private readonly overview: ImageBitmap,
  ) {
    this.width = header.width;
    this.height = header.height;
    const isPhone = matchMedia("(pointer: coarse)").matches;
    const megabytes = isPhone ? MEGABYTES.phone : MEGABYTES.computer;
    this.room = Math.round((megabytes * 2 ** 20) / (header.tile * header.tile * 4));
    this.levels = [];
    for (let n = 0, first = 0; n < header.levels; n++) {
      const across = Math.ceil(this.width / 2 ** n / header.tile);
      const down = Math.ceil(this.height / 2 ** n / header.tile);
      this.levels.push({ across, down, first });
      first += across * down;
    }
  }

  static async open(url: string, signal?: AbortSignal): Promise<Levels> {
    let start = await bytesOf(url, 0, FIRST, signal);
    const view = new DataView(start.buffer);
    if (start.length < 8 || view.getUint32(0) !== 0x4f414c56) {
      throw new Error("This is not the copy of a large picture.");
    }
    const after = 8 + view.getUint32(4, true);
    const header: Header = JSON.parse(new TextDecoder().decode(start.subarray(8, after)));
    let squares = 0;
    for (let n = 0; n < header.levels; n++) {
      const side = header.tile * 2 ** n;
      squares += Math.ceil(header.width / side) * Math.ceil(header.height / side);
    }
    const base = after + squares * 8 + header.overview;
    if (base > start.length) {
      const rest = await bytesOf(url, start.length, base, signal);
      const both = new Uint8Array(base);
      both.set(start);
      both.set(rest, start.length);
      start = both;
    }
    const index = new Uint32Array(start.slice(after, after + squares * 8).buffer);
    const overview = await unpack(start.slice(base - header.overview, base));
    return new Levels(url, header, index, base, overview);
  }

  close(): void {
    this.closed = true;
    this.onLoad = null;
    for (const request of this.loading.values()) request.abort();
    for (const square of this.ready.values()) square.close();
    for (const waiting of this.needed.values()) for (const done of waiting) done(null);
    this.ready.clear();
    this.needed.clear();
    this.overview.close();
  }

  /** Whether all that was on the screen the last time is there as sharp as it gets. */
  isSharp = false;

  /** Whether there is any picture between these places, for mosaics with empty corners. */
  hasPicture({ x0, y0, x1, y1 }: Bounds): boolean {
    const { tile, levels } = this.header;
    // At a size at which a few squares cover the place.
    const n = clamp(Math.ceil(Math.log2(Math.max(x1 - x0, y1 - y0) / tile)), 0, levels - 1);
    const side = tile * 2 ** n;
    const { across, down, first } = this.levels[n]!;
    for (let row = Math.floor(y0 / side); row * side < y1 && row < down; row++)
      for (let column = Math.floor(x0 / side); column * side < x1 && column < across; column++)
        if (this.bytes(first + row * across + column)) return true;
    return false;
  }

  /** All of it at a small size, to look for something in it. */
  small(): ImageData {
    const { width, height } = this.overview;
    const ctx = new OffscreenCanvas(width, height).getContext("2d")!;
    ctx.drawImage(this.overview, 0, 0);
    return ctx.getImageData(0, 0, width, height);
  }

  /** Draws all of it, as small as this. */
  drawAll(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(this.overview, 0, 0, width, height);
  }

  private bytes(square: number): number {
    return this.index[square * 2 + 1]!;
  }

  private start(square: number): number {
    return this.base + this.index[square * 2]! * UNIT;
  }

  /** The size of which one pixel covers at most one of the screen. */
  private levelFor(scale: number): number {
    return clamp(Math.floor(Math.log2(SOFT / scale)), 0, this.header.levels);
  }

  // --- Drawing -------------------------------------------------------------------------------

  /** Draws what is on the screen, and loads what is missing. */
  readonly paint = (ctx: CanvasRenderingContext2D, view: View, size: StageSize): void => {
    if (this.closed) return;
    const { ratio } = size;
    const scale = view.scale * ratio;
    const [left, top] = [view.x * ratio, view.y * ratio];
    const { width, height } = ctx.canvas;
    const n = this.levelFor(scale);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Squares at the edges may be filled up with something that is not the picture.
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, this.width * scale, this.height * scale);
    ctx.clip();
    ctx.imageSmoothingEnabled = scale < 4; // up close, people want to see the pixels
    ctx.imageSmoothingQuality = n === this.header.levels ? "high" : "medium";
    if (n >= this.header.levels) {
      const grown = 2 ** this.header.levels * scale;
      const { width: w, height: h } = this.overview;
      ctx.drawImage(this.overview, left, top, w * grown, h * grown);
      ctx.restore();
      this.isSharp = true;
      return this.want([]);
    }
    const side = this.header.tile * 2 ** n * scale; // of a square on the screen
    const { across, down } = this.levels[n]!;
    const x0 = Math.max(0, Math.floor(-left / side));
    const y0 = Math.max(0, Math.floor(-top / side));
    const x1 = Math.min(across, Math.ceil((width - left) / side));
    const y1 = Math.min(down, Math.ceil((height - top) / side));
    const wanted: { square: number; far: number }[] = [];
    const [middleX, middleY] = [(width / 2 - left) / side - 0.5, (height / 2 - top) / side - 0.5];
    for (let row = y0; row < y1; row++)
      for (let column = x0; column < x1; column++) {
        const square = this.levels[n]!.first + row * across + column;
        if (this.bytes(square) === BLANK) continue;
        // Whole pixels of the screen, or thin lines would show between the squares.
        const x = Math.round(left + column * side);
        const y = Math.round(top + row * side);
        const w = Math.round(left + (column + 1) * side) - x;
        const h = Math.round(top + (row + 1) * side) - y;
        const bitmap = this.use(square);
        if (bitmap) {
          this.put(ctx, bitmap, x, y, w, h);
          continue;
        }
        this.standIn(ctx, n, column, row, [x, y, w, h]);
        wanted.push({ square, far: Math.hypot(column - middleX, row - middleY) });
      }
    ctx.restore();
    this.isSharp = !wanted.length;
    wanted.sort((a, b) => a.far - b.far);
    const next = wanted.map((w) => w.square);
    // What is needed first after moving or zooming out: the ring around, and the next size.
    for (let row = y0 - 1; row <= y1; row++)
      for (let column = x0 - 1; column <= x1; column++) {
        const isOutside = row < y0 || row >= y1 || column < x0 || column >= x1;
        if (isOutside && row >= 0 && row < down && column >= 0 && column < across)
          next.push(this.levels[n]!.first + row * across + column);
      }
    const above = this.levels[n + 1];
    if (above)
      for (let row = y0 >> 1; row < above.down && row * 2 < y1; row++)
        for (let column = x0 >> 1; column < above.across && column * 2 < x1; column++)
          next.push(above.first + row * above.across + column);
    this.want(next.filter((square) => this.bytes(square) && !this.ready.has(square)));
  };

  /** Draws the part of a smaller size, and what is there of the larger one on top. */
  private standIn(
    ctx: CanvasRenderingContext2D,
    n: number,
    column: number,
    row: number,
    [x, y, w, h]: [number, number, number, number],
  ): void {
    const { tile, levels } = this.header;
    let source: ImageBitmap = this.overview;
    let part = tile / 2 ** (levels - n); // of the source, in its pixels
    let [fromX, fromY] = [column * part, row * part];
    for (let up = n + 1; up < levels; up++) {
      const { first, across } = this.levels[up]!;
      const steps = up - n;
      const found = this.use(first + (row >> steps) * across + (column >> steps));
      if (!found) continue;
      source = found;
      part = tile / 2 ** steps;
      fromX = (column % 2 ** steps) * part;
      fromY = (row % 2 ** steps) * part;
      break;
    }
    ctx.drawImage(source, fromX, fromY, part, part, x, y, w, h);
    const below = this.levels[n - 1];
    if (!below) return;
    for (let i = 0; i < 4; i++) {
      const [dx, dy] = [i % 2, i >> 1];
      const [c, r] = [column * 2 + dx, row * 2 + dy];
      if (c >= below.across || r >= below.down) continue;
      const bitmap = this.use(below.first + r * below.across + c);
      if (bitmap) this.put(ctx, bitmap, x + (w * dx) / 2, y + (h * dy) / 2, w / 2, h / 2);
    }
  }

  /** Draws a square. Those at the right and the bottom of the picture may be smaller. */
  private put(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    square: ImageBitmap,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    const { tile } = this.header;
    ctx.drawImage(square, x, y, (w * square.width) / tile, (h * square.height) / tile);
  }

  private use(square: number): ImageBitmap | undefined {
    const found = this.ready.get(square);
    if (found) {
      this.ready.delete(square);
      this.ready.set(square, found);
    }
    return found;
  }

  // --- Loading -------------------------------------------------------------------------------

  private want(squares: number[]): void {
    this.wanted = squares;
    const still = new Set(squares);
    // A request that nobody waits for any more makes room for one that somebody does.
    for (const request of new Set(this.loading.values())) {
      const its = [...this.loading].filter(([, r]) => r === request).map(([square]) => square);
      if (its.some((square) => still.has(square) || this.needed.has(square))) continue;
      request.abort();
      for (const square of its) this.loading.delete(square);
    }
    this.load();
  }

  private load(): void {
    if (this.closed) return;
    const isMissing = (square: number) => !this.ready.has(square) && !this.loading.has(square);
    while (new Set(this.loading.values()).size < AT_ONCE) {
      const urgent = [...this.needed.keys(), ...this.wanted].filter(isMissing);
      if (!urgent.length) return;
      void this.fetch(this.together(urgent));
    }
  }

  /** The most urgent square, and those after it in the file that are wanted as well. */
  private together(urgent: number[]): number[] {
    const byStart = new Map(urgent.map((square) => [this.start(square), square]));
    const run = [urgent[0]!];
    let end = this.start(urgent[0]!);
    for (const square of run) {
      end += Math.ceil(this.bytes(square) / UNIT) * UNIT;
      const next = byStart.get(end);
      if (next !== undefined && end - this.start(run[0]!) < TOGETHER) run.push(next);
    }
    return run;
  }

  private async fetch(run: number[]): Promise<void> {
    const request = new AbortController();
    for (const square of run) this.loading.set(square, request);
    const from = this.start(run[0]!);
    const last = run.at(-1)!;
    try {
      const bytes = await bytesOf(
        this.url,
        from,
        this.start(last) + this.bytes(last),
        request.signal,
      );
      this.failures = 0;
      await Promise.all(
        run.map(async (square) => {
          const at = this.start(square) - from;
          const bitmap = await unpack(bytes.slice(at, at + this.bytes(square)));
          if (this.closed) return bitmap.close();
          this.ready.set(square, bitmap);
          this.loading.delete(square);
          for (const done of this.needed.get(square) ?? []) done(bitmap);
          this.needed.delete(square);
          this.onLoad?.();
        }),
      );
      this.forget();
    } catch {
      if (!request.signal.aborted) await this.recover();
    }
    for (const square of run) if (this.loading.get(square) === request) this.loading.delete(square);
    this.load();
  }

  /** The address expired, or the network is gone: goes on slower and slower until it is back. */
  private async recover(): Promise<void> {
    this.failures += 1;
    await new Promise((done) => setTimeout(done, Math.min(500 * 2 ** this.failures, 15_000)));
    this.url = (await this.renew?.().catch(() => null)) ?? this.url;
    if (this.failures <= 5) return;
    for (const waiting of this.needed.values()) for (const done of waiting) done(null);
    this.needed.clear();
  }

  /** Drops the squares that were not on the screen for the longest time. */
  private forget(): void {
    for (const [square, bitmap] of this.ready) {
      if (this.ready.size <= this.room) return;
      if (this.needed.has(square)) continue;
      bitmap.close();
      this.ready.delete(square);
    }
  }

  // --- Parts for models ----------------------------------------------------------------------

  /**
   * A part of the picture as sharp as it is in the original, but no larger than asked for.
   *
   * @param region In pixels of the picture. What is outside of it stays empty.
   * @param most The longest side of the result.
   */
  async cut(region: Bounds, most: number): Promise<OffscreenCanvas> {
    const [w, h] = [region.x1 - region.x0, region.y1 - region.y0];
    const scale = Math.min(1, most / Math.max(w, h));
    const out = new OffscreenCanvas(
      Math.max(1, Math.round(w * scale)),
      Math.max(1, Math.round(h * scale)),
    );
    const ctx = out.getContext("2d", { willReadFrequently: true })!;
    ctx.imageSmoothingQuality = "high";
    const n = this.levelFor(scale);
    const place = (bitmap: ImageBitmap, x: number, y: number, side: number) => {
      const [left, top] = [(x - region.x0) * scale, (y - region.y0) * scale];
      this.put(ctx, bitmap, left, top, side * scale, side * scale);
    };
    if (n >= this.header.levels) {
      place(this.overview, 0, 0, this.header.tile * 2 ** n);
      return out;
    }
    const side = this.header.tile * 2 ** n;
    const { across, down, first } = this.levels[n]!;
    const parts: Promise<void>[] = [];
    for (let row = Math.max(0, Math.floor(region.y0 / side)); row * side < region.y1; row++)
      for (let c = Math.max(0, Math.floor(region.x0 / side)); c * side < region.x1; c++) {
        if (row >= down || c >= across) break;
        const square = first + row * across + c;
        if (this.bytes(square) === BLANK) continue;
        parts.push(
          this.get(square).then((bitmap) => {
            if (!bitmap) throw new Error("A part of this picture could not be loaded.");
            place(bitmap, c * side, row * side, side);
          }),
        );
      }
    this.load();
    await Promise.all(parts);
    return out;
  }

  private get(square: number): Promise<ImageBitmap | null> {
    const found = this.use(square);
    if (found) return Promise.resolve(found);
    return new Promise((done) => {
      this.needed.set(square, [...(this.needed.get(square) ?? []), done]);
    });
  }
}
