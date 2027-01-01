/** Draws how strong each frequency is over time, from the lowest at the lower edge. */
import { cssColor } from "@/lib/theme";
import type { View } from "./plot";

interface Strengths {
  /** Decibels, one column after the other, each from the lowest frequency. */
  values: Float32Array;
  rows: number;
  /** What is as light as nothing, and what is darkest. */
  typical: [number, number];
}

export class Picture {
  private readonly canvas = document.createElement("canvas");

  draw(
    ctx: CanvasRenderingContext2D,
    { values, rows, typical }: Strengths,
    step: number,
    view: View,
    width: number,
    top: number,
    height: number,
  ): void {
    const all = values.length / rows;
    const first = Math.max(0, Math.floor(view.from / step) - 1);
    const last = Math.min(all, Math.ceil((view.from + width / view.scale) / step) + 2);
    // Of more columns than pixels, neighbors are drawn as their mean.
    const each = Math.max(1, Math.floor((last - first) / width));
    const columns = Math.ceil((last - first) / each);
    if (columns < 1 || Number.isNaN(typical[0])) return;
    const { canvas } = this;
    canvas.width = columns;
    canvas.height = rows;
    const own = canvas.getContext("2d")!;
    const image = own.createImageData(columns, rows);
    const ramp = rampOf();
    const by = 255 / Math.max(1e-9, typical[1] - typical[0]);
    for (let c = 0; c < columns; c++)
      for (let r = 0; r < rows; r++) {
        let [sum, count] = [0, 0];
        for (let k = first + c * each; k < Math.min(last, first + (c + 1) * each); k++) {
          const value = values[k * rows + r]!;
          if (Number.isNaN(value)) continue;
          sum += value;
          count++;
        }
        if (!count) continue;
        const level = Math.max(0, Math.min(255, Math.round((sum / count - typical[0]) * by)));
        image.data.set(ramp.subarray(level * 4, level * 4 + 4), ((rows - 1 - r) * columns + c) * 4);
      }
    own.putImageData(image, 0, 0);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, width, height);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    // Each column is around its time.
    const x = ((first - 0.5) * step - view.from) * view.scale;
    ctx.drawImage(canvas, x, top, columns * each * step * view.scale, height);
    ctx.restore();
  }
}

let made: { for: string; ramp: Uint8ClampedArray } | null = null;
/** From the color of the sheet over blue to the color of the lines, in 256 steps. */
function rampOf(): Uint8ClampedArray {
  const stops = ["surface", "trace-2", "trace-1"].map((name) => cssColor(name));
  const key = stops.join();
  if (made?.for === key) return made.ramp;
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  ctx.canvas.width = 256;
  const gradient = ctx.createLinearGradient(0, 0, 256, 0);
  stops.forEach((color, i) => {
    gradient.addColorStop(i / (stops.length - 1), color);
  });
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 256, 1);
  made = { for: key, ramp: ctx.getImageData(0, 0, 256, 1).data };
  return made.ramp;
}
