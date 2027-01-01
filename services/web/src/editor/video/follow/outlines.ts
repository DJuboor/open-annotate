/**
 * Makes outlines and brushed areas anew in every frame, inside the box that was followed there. The
 * model is the one of Smart select. An outline that only moves with its box soon fits badly,
 * because people and animals change their form.
 */
import { type Form, overlapOf, toMask } from "../../canvas/convert";
import { knowMask } from "../../canvas/draw";
import type { BrowserSegmenter } from "../../canvas/tools/smart/segmenter";
import type { TrackShape } from "../tracks";
import { Seeker } from "./engine";
import { boxAround } from "./shapes";
import type { Box } from "./tracker";
import type { Video } from "./worker";

const AROUND = 2; // how much of the picture the model sees, in times of the longer side of the box
const ALIKE = 0.7; // how much of what a person drew the model has to find, or it sees another thing

export type AreaKind = "polygon" | "mask";

export class Outliner {
  private readonly frames: Seeker;

  constructor(
    private readonly segmenter: BrowserSegmenter,
    private readonly video: Video,
  ) {
    this.frames = new Seeker(video);
  }

  close(): void {
    this.frames.close();
  }

  /** Whether the model sees the same thing in a box as the person who drew it. */
  async agrees(frame: number, kind: AreaKind, shape: TrackShape): Promise<boolean> {
    const { width, height } = this.video;
    const seen = await this.at(frame, kind, boxAround(kind, shape));
    const [a, b] = [shape, seen].map(
      (data) => data && toMask({ kind, data: data as Form["data"] }, width, height),
    );
    return !!a && !!b && overlapOf(a, b) >= ALIKE;
  }

  /** What is in a box. Null when the model sees nothing there. */
  async at(frame: number, kind: AreaKind, [x, y, w, h]: Box): Promise<TrackShape | null> {
    const { width, height } = this.video;
    const reach = (Math.max(w, h) * AROUND) / 2;
    const [cx, cy] = [x + w / 2, y + h / 2];
    const region = {
      x0: Math.round(Math.max(0, cx - reach)),
      y0: Math.round(Math.max(0, cy - reach)),
      x1: Math.round(Math.min(width, cx + reach)),
      y1: Math.round(Math.min(height, cy + reach)),
    };
    const source = async (_: unknown, side: number) => {
      const all = await this.frames.at(frame);
      const size = { resizeWidth: side, resizeHeight: side, resizeQuality: "high" } as const;
      const { x0, y0, x1, y1 } = region;
      const pixels = await createImageBitmap(all, x0, y0, x1 - x0, y1 - y0, size);
      all.close();
      return pixels;
    };
    const subject = { key: `${this.video.url} ${frame}`, source, width, height };
    const box = { x0: x, y0: y, x1: x + w, y1: y + h };
    const found = await this.segmenter.find(subject, { points: [], box, region, kind, guess: 0 });
    if (found?.kind === "mask") knowMask(found.data, found.outline);
    return (found?.data as TrackShape | undefined) ?? null;
  }
}
