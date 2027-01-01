/**
 * The spectrogram of the part in view, put together from tiles. They are computed in a worker,
 * those in sight first and then those next to them, so that the next page is there at once.
 */
import { type Axis, type Look, pitch } from "./look";
import type { Sound } from "./samples";
import { type Done, type Job, LEVEL, LONGEST_PIECE } from "./spectrum.worker";
import type { TapeView } from "./tape";

const COLUMNS = 256; // of a tile
const MOST_PIECES = 8; // per column, so that short sounds are seen from far away
const MOST_SAMPLES = 1 << 22; // the server gives at once
const LONGEST_SPAN = 1 << 26; // samples that it reads for it
const AT_ONCE = 3; // tiles whose sound is on its way
const MOST_TILES = 120; // that are kept
const AGAIN = 3000; // ms before a tile that did not come is asked for again
const CLEAR = 50; // decibels between a sound and the noise behind it in a good recording
const SHIFT = 4; // levels that the loudest may change before all tiles are painted again
const ROWS = 32; // tiles are so many rows high, or a multiple, and drawn a little lower
const FONT = '10px "Hanken Grotesk Variable", system-ui, sans-serif';

interface Tile {
  /** Zoom levels are half octaves apart, and tiles drawn a little smaller than they are. */
  zoom: number;
  n: number;
  state: "asked" | "ready" | "too far" | "failed";
  failedAt: number;
  levels: Uint8Array<ArrayBuffer> | null;
  loud: number;
  quiet: number;
  picture: HTMLCanvasElement | null;
  paintedFor: string;
}

const scaleOf = (zoom: number): number => 2 ** (zoom / 2); // pixels per ms

export class Spectrum {
  private readonly worker = new Worker(new URL("./spectrum.worker.ts", import.meta.url), {
    type: "module",
  });
  private readonly computed = new Map<number, (done: Done) => void>();
  private jobs = 0;
  private tiles = new Map<string, Tile>();
  /** Those of the same sound and frequencies with other pieces or another height, until then. */
  private former = new Map<string, Tile>();
  private place = "";
  private shape = "";
  private sound: Sound | null = null;
  /** How tiles are made at the moment. */
  private made = { window: 0, rows: 0, scale: "mel" as Look["scale"], low: 0, high: 0 };
  private asked = 0;
  /** What becomes the darkest, and what the sounds stand out from. */
  private loudest = 0;
  private background = 0;
  /** Some of it is so far away that it is not computed. */
  isTooFar = false;

  constructor(private readonly redraw: () => void) {
    this.worker.onmessage = ({ data }: MessageEvent<Done>) => {
      this.computed.get(data.id)?.(data);
      this.computed.delete(data.id);
    };
  }

  destroy(): void {
    this.worker.terminate();
  }

  draw(
    ctx: CanvasRenderingContext2D,
    sound: Sound,
    view: TapeView,
    width: number,
    top: number,
    height: number,
    look: Look,
    axis: Axis,
    ink: string,
    ratio: number,
  ): void {
    const rows = Math.ceil(height / ROWS) * ROWS;
    const place = [look.scale, axis.low, axis.high].join();
    const shape = [place, look.window, rows].join();
    if (sound !== this.sound || place !== this.place) {
      this.tiles.clear();
      this.former.clear();
      this.loudest = 0;
    } else if (shape !== this.shape) {
      if ([...this.tiles.values()].some((t) => t.picture)) this.former = this.tiles;
      this.tiles = new Map();
    }
    Object.assign(this, { sound, place, shape });
    this.made = { window: look.window, rows, scale: look.scale, ...axis.band };

    const zoom = Math.ceil(2 * Math.log2(view.scale) - 1e-6);
    const length = COLUMNS / scaleOf(zoom); // ms of a tile
    const end = Math.ceil((view.from + width / view.scale) / length);
    const start = Math.floor(view.from / length);
    const inSight = Array.from({ length: end - start }, (_, i) => this.tile(zoom, start + i));
    this.isTooFar = inSight.some((t) => t.state === "too far");
    this.measure();

    // Whole pixels of the screen, or there is a line between two tiles.
    const x = (ms: number) => Math.round((ms - view.from) * view.scale * ratio) / ratio;
    const put = (tile: Tile) => {
      const own = COLUMNS / scaleOf(tile.zoom);
      const left = x(tile.n * own);
      const picture = this.painted(tile, ink, look.range);
      if (picture) ctx.drawImage(picture, left, top, x((tile.n + 1) * own) - left, height);
    };
    for (const tile of inSight) {
      if (tile.levels) {
        put(tile);
        continue;
      }
      const [from, to] = [tile.n * length, (tile.n + 1) * length];
      const others = this.standingIn(zoom, from, to);
      if (!others.length) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x(from), top, x(to) - x(from), height);
      ctx.clip();
      for (const other of others) put(other);
      ctx.restore();
    }
    this.askFor(zoom, start, end);
  }

  private tile(zoom: number, n: number): Tile {
    const key = `${zoom}:${n}`;
    const found = this.tiles.get(key) ?? {
      zoom,
      n,
      state: "failed",
      failedAt: Number.NEGATIVE_INFINITY,
      levels: null,
      loud: 0,
      quiet: 0,
      picture: null,
      paintedFor: "",
    };
    this.tiles.delete(key);
    this.tiles.set(key, found); // the last ones are those seen last
    return found;
  }

  /** What is shown until a tile is there: those of the closest other zoom for the same time. */
  private standingIn(zoom: number, from: number, to: number): Tile[] {
    const levels = new Map<number, Tile[]>();
    for (const tile of [...this.former.values(), ...this.tiles.values()]) {
      const own = COLUMNS / scaleOf(tile.zoom);
      if (!tile.levels || tile.n * own >= to || (tile.n + 1) * own <= from) continue;
      const same = levels.get(tile.zoom);
      if (same) same.push(tile);
      else levels.set(tile.zoom, [tile]);
    }
    const [closest] = [...levels].sort(([a], [b]) => Math.abs(a - zoom) - Math.abs(b - zoom));
    return closest?.[1] ?? [];
  }

  /** Asks for what is in sight, then for the pages after and before it. */
  private askFor(zoom: number, start: number, end: number): void {
    const page = end - start;
    const wanted = [
      ...Array.from({ length: page }, (_, i) => start + i),
      ...Array.from({ length: page }, (_, i) => end + i),
      ...Array.from({ length: page }, (_, i) => start - 1 - i),
    ];
    const now = performance.now();
    for (const n of wanted) {
      if (this.asked >= AT_ONCE) break;
      if (n < 0) continue;
      const tile = this.tile(zoom, n);
      if (tile.state === "failed" && now - tile.failedAt > AGAIN) void this.compute(tile);
    }
    for (const key of this.tiles.keys()) {
      if (this.tiles.size <= MOST_TILES) break;
      this.tiles.delete(key);
    }
  }

  private async compute(tile: Tile): Promise<void> {
    const { shape } = this;
    const { window, ...made } = this.made;
    const sound = this.sound!;
    const { rate } = sound;
    const size = Math.max(16, Math.min(LONGEST_PIECE, Math.round((window * rate) / 1000)));
    const step = rate / 1000 / scaleOf(tile.zoom); // samples per column
    const most = Math.max(1, Math.min(MOST_PIECES, Math.floor(MOST_SAMPLES / COLUMNS / size)));
    const perColumn = Math.max(1, Math.min(most, Math.ceil(step / size)));
    const every = step / perColumn;
    if (COLUMNS * step > LONGEST_SPAN) {
      tile.state = "too far";
      return;
    }
    tile.state = "asked";
    this.asked++;
    try {
      const first = tile.n * COLUMNS * step + every / 2 - size / 2;
      const pieces = await sound.read(first, size, COLUMNS * perColumn, every);
      if (this.shape !== shape || this.sound !== sound) return;
      const done = await this.run({ id: ++this.jobs, pieces, size, perColumn, rate, ...made });
      Object.assign(tile, {
        state: "ready",
        levels: done.levels,
        loud: done.loud,
        quiet: done.quiet,
      });
    } catch {
      Object.assign(tile, { state: "failed", failedAt: performance.now() });
    } finally {
      this.asked--;
      this.redraw();
    }
  }

  private run(job: Job): Promise<Done> {
    return new Promise((resolve) => {
      this.computed.set(job.id, resolve);
      this.worker.postMessage(job, [job.pieces.buffer]);
    });
  }

  /** Takes nearly the loudest of what was seen, and not one loud bang, and the usual noise. */
  private measure(): void {
    const all = [...this.tiles.values()].filter((t) => t.loud);
    if (!all.length) return;
    const at = (levels: number[], share: number) =>
      levels.sort((a, b) => a - b)[Math.floor(share * (all.length - 1))]!;
    const loudest = at(all.map((t) => t.loud), 0.85); // biome-ignore format: short
    const background = at(all.map((t) => t.quiet), 0.5); // biome-ignore format: short
    const isOther = (a: number, b: number) => Math.abs(a - b) > SHIFT;
    if (!isOther(loudest, this.loudest) && !isOther(background, this.background)) return;
    Object.assign(this, { loudest, background });
  }

  /** Ink on paper: the louder, the darker. What stands out less from noise gets less range. */
  private painted(tile: Tile, ink: string, range: number): HTMLCanvasElement | null {
    const { levels } = tile;
    if (!levels) return null;
    const wanted = [ink, range, this.loudest, this.background].join();
    if (tile.picture && tile.paintedFor === wanted) return tile.picture;
    tile.picture ??= document.createElement("canvas");
    tile.paintedFor = wanted;
    const rows = levels.length / COLUMNS;
    tile.picture.width = COLUMNS;
    tile.picture.height = rows;
    const ctx = tile.picture.getContext("2d")!;
    const above = (this.loudest - this.background) * LEVEL;
    const decibels = range * Math.max(0.1, Math.min(1, above / CLEAR));
    const strength = Uint8Array.from({ length: 256 }, (_, level) => {
      const share = 1 + ((level - this.loudest) * LEVEL) / decibels;
      return Math.max(0, Math.min(1, share)) * 255;
    });
    const image = ctx.createImageData(COLUMNS, rows);
    for (let i = 0; i < levels.length; i++) image.data[4 * i + 3] = strength[levels[i]!]!;
    ctx.putImageData(image, 0, 0);
    ctx.globalCompositeOperation = "source-in"; // the color, as strong as what is there
    ctx.fillStyle = ink;
    ctx.fillRect(0, 0, COLUMNS, rows);
    return tile.picture;
  }
}

/** The frequencies at the side, or on a phone inside, where there is no room beside it. */
export function drawFrequencies(
  ctx: CanvasRenderingContext2D,
  axis: Axis,
  top: number,
  height: number,
  isInside: boolean,
  colors: { ink2: string; ink3: string; surface: string },
): void {
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  ctx.textAlign = isInside ? "left" : "right";
  const x = isInside ? 8 : -8;
  for (const mark of axis.marks(height)) {
    const y = top + height * (1 - axis.heightOf(mark));
    const text = Math.max(top + 6, Math.min(top + height - 6, y)); // whole at both ends
    if (isInside) {
      ctx.lineWidth = 3;
      ctx.strokeStyle = colors.surface;
      ctx.strokeText(pitch(mark), x, text);
    }
    ctx.fillStyle = isInside ? colors.ink2 : colors.ink3;
    ctx.fillText(pitch(mark), x, text);
    ctx.fillRect(isInside ? 0 : -4, Math.round(y), 4, 1);
  }
  ctx.textAlign = "left";
}
