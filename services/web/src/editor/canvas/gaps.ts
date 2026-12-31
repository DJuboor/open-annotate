/**
 * What nobody labeled yet, for work where every pixel belongs to something. What is labeled
 * already goes dark, so that a gap between two things shines.
 */
import { formOf } from "./draw";
import type { Shape } from "./geometry";

const MOST = 1600; // pixels along the longer side; a gap thinner than this shows is no gap

export class Gaps {
  /** The part of the picture that no label covers, from 0 to 1. */
  share = 1;
  private readonly canvas = document.createElement("canvas");

  /** Works it out again. Shapes of other people do not count. */
  update(shapes: readonly Shape[], width: number, height: number): void {
    const { canvas } = this;
    const scale = Math.min(1, MOST / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    ctx.fillStyle = "#000";
    for (const shape of shapes)
      if (shape.look !== "ghost" && ["bbox", "polygon", "mask"].includes(shape.kind))
        ctx.fill(formOf(shape).path, "evenodd");
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let open = 0;
    // Where two outlines meet, both cover the pixel in part. That is no gap.
    for (let i = 3; i < data.length; i += 4) if (data[i]! < 100) open++;
    this.share = (open * 4) / data.length;
  }

  /** Draws it over a picture of this size, in the pixels of the picture. */
  paint(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    ctx.globalAlpha = 0.78;
    ctx.drawImage(this.canvas, 0, 0, width, height);
    ctx.globalAlpha = 1;
  }
}

/** A share as people read it: nothing left is 0%, and a last bit is not rounded away. */
export function shareLeft(share: number): string {
  const percent = share * 100;
  if (percent > 0 && percent < 0.1) return "less than 0.1%";
  return `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
}
