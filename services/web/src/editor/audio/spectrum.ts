/** The spectrogram of the part in view. It is computed in a worker, the newest view first. */
import type { Samples } from "./samples";
import { type Done, heightOf, type Job, SIZE } from "./spectrum.worker";
import type { TapeView } from "./tape";

const MARKS = [500, 1000, 2000, 4000, 8000];
const MOST = 4; // pieces of sound per column, so short sounds are seen from far away

export class Spectrum {
  private readonly worker = new Worker(new URL("./spectrum.worker.ts", import.meta.url), {
    type: "module",
  });
  private readonly picture = document.createElement("canvas");
  /** What the picture shows. */
  private shown: (TapeView & { width: number }) | null = null;
  private wanted = "";
  private busy = false;
  private count = 0;

  constructor(private readonly redraw: () => void) {}

  destroy(): void {
    this.worker.terminate();
  }

  private ask(
    samples: Samples,
    view: TapeView,
    width: number,
    rows: number,
    loudest: number,
    ink: string,
  ): void {
    const key = [view.from, view.scale, width, rows, ink].join();
    if (this.busy || key === this.wanted) return;
    this.wanted = key;
    this.busy = true;
    const { values, rate } = samples;
    const step = rate / 1000 / view.scale; // samples per column
    const perColumn = Math.max(1, Math.min(MOST, Math.ceil(step / SIZE)));
    const columns = Math.ceil(width);
    const pieces = new Float32Array(columns * perColumn * SIZE);
    for (let i = 0; i < columns * perColumn; i++) {
      const middle = (view.from * rate) / 1000 + ((i + 0.5) / perColumn) * step;
      const start = Math.round(middle) - SIZE / 2;
      const from = Math.max(0, start);
      if (start + SIZE > from)
        pieces.set(values.subarray(from, start + SIZE), i * SIZE + from - start);
    }
    const id = ++this.count;
    this.worker.onmessage = ({ data }: MessageEvent<Done>) => {
      this.busy = false;
      this.paint(data.levels, columns, rows, ink);
      this.shown = { ...view, width: columns };
      this.redraw();
    };
    this.worker.postMessage({ id, pieces, perColumn, rows, rate, loudest } satisfies Job, [
      pieces.buffer,
    ]);
  }

  /** Ink on paper: the louder, the darker. */
  private paint(levels: Uint8Array, columns: number, rows: number, ink: string): void {
    this.picture.width = columns;
    this.picture.height = rows;
    const ctx = this.picture.getContext("2d")!;
    const color = Number.parseInt(ink.slice(1), 16); // #rrggbb, as all colors in styles.css
    const [r, g, b] = [color >> 16, (color >> 8) & 255, color & 255];
    const image = ctx.createImageData(columns, rows);
    for (let i = 0; i < levels.length; i++) {
      image.data[4 * i] = r;
      image.data[4 * i + 1] = g;
      image.data[4 * i + 2] = b;
      image.data[4 * i + 3] = levels[i]!;
    }
    ctx.putImageData(image, 0, 0);
  }

  draw(
    ctx: CanvasRenderingContext2D,
    samples: Samples,
    view: TapeView,
    width: number,
    top: number,
    height: number,
    loudest: number,
    colors: { ink: string; ink3: string; surface: string },
  ): void {
    this.ask(samples, view, width, height, loudest, colors.ink);
    const { shown } = this;
    if (shown) {
      // Until the new one is there, the last one moves along.
      const x = (shown.from - view.from) * view.scale;
      const w = (shown.width / shown.scale) * view.scale;
      ctx.drawImage(this.picture, x, top, w, height);
    }
    ctx.font = '10px "Hanken Grotesk Variable", system-ui, sans-serif';
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillStyle = colors.ink3;
    for (const mark of MARKS) {
      const y = top + height * (1 - heightOf(mark, samples.rate / 2));
      ctx.fillText(mark < 1000 ? `${mark} Hz` : `${mark / 1000} kHz`, -8, y);
      ctx.fillRect(-4, Math.round(y), 4, 1);
    }
    ctx.textAlign = "left";
  }
}
