/** Follows outlines and masks with a model that somebody connected, one object after the other. */
import { http, type Schemas } from "@/api/client";
import { boundsOf, type Form, toMask, toPolygon } from "../../canvas/convert";
import { clamp, type ShapeData } from "../../canvas/geometry";
import type { Keyframe, Track } from "../../types";
import { shapeAt, type TrackShape } from "../tracks";
import type { Plan } from "./plan";

const FURTHEST = 999; // frames that models accept at once
const PIECE = 30; // frames of the first request, which shows how quick the model is
const SECONDS = 12; // how long every other request should take, so that people see how far it is
const PATIENCE = 40; // the server waits a minute for a model

export interface Wanted {
  job: number;
  plan: Plan;
  kind: Form["kind"];
  classId: string;
  /** Where the object is, and in which frame it goes on from. */
  shape: TrackShape;
  from: number;
}

/** What was found since the last time. */
export interface Found {
  job: number;
  keyframes: Keyframe[];
  at: number;
  done: "end" | "gone" | null;
}

export class ServerEngine {
  private waiting: Wanted[] = [];
  private current: { job: number; stop: AbortController } | null = null;

  constructor(
    private readonly video: { taskId: string; modelId: string; width: number; height: number },
    private readonly tell: (found: Found) => void,
    /** What the model said when it did not work. */
    private readonly failed: (error: unknown) => void,
  ) {}

  follow(wanted: Wanted): void {
    this.waiting.push(wanted);
    void this.work();
  }

  stop(jobs: readonly number[]): void {
    this.waiting = this.waiting.filter(({ job }) => !jobs.includes(job));
    if (this.current && jobs.includes(this.current.job)) this.current.stop.abort();
  }

  private async work(): Promise<void> {
    if (this.current) return;
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
      const stop = new AbortController();
      this.current = { job: next.job, stop };
      try {
        await this.through(next, stop.signal);
      } catch (error) {
        if (!stop.signal.aborted) {
          this.waiting = [];
          this.failed(error);
        }
      }
    }
    this.current = null;
  }

  /** Asks for the frames after it piece by piece, each from where the last one ended. */
  private async through(wanted: Wanted, signal: AbortSignal): Promise<void> {
    const { job, kind, plan } = wanted;
    let { shape, from } = wanted;
    let length = PIECE;
    let isAgain = false;
    while (from !== plan.to) {
      const to = plan.way > 0 ? Math.min(plan.to, from + length) : Math.max(plan.to, from - length);
      const started = performance.now();
      const track = await this.ask(wanted, shape, from, to, signal);
      signal.throwIfAborted();
      const last = track && shapeAt(track, to);
      const seconds = (performance.now() - started) / 1000;
      const most = Math.min(FURTHEST, Math.floor((Math.abs(to - from) * PATIENCE) / seconds));
      if (!last && !isAgain && to !== plan.to && most > Math.abs(to - from)) {
        // It may only be behind something. The model remembers it within one request.
        [length, isAgain] = [most, true];
        continue;
      }
      isAgain = false;
      const keyframes = track ? this.keyframesIn(track, kind, from, to) : [];
      const done = !last ? "gone" : to === plan.to ? "end" : null;
      this.tell({ job, keyframes, at: to, done });
      if (!last) return;
      [shape, from] = [last, to];
      length = clamp(Math.round((length * SECONDS) / seconds), PIECE / 2, FURTHEST);
    }
  }

  private async ask(
    { classId }: Wanted,
    shape: TrackShape,
    from: number,
    to: number,
    signal: AbortSignal,
  ): Promise<Track | null> {
    const { x0, y0, x1, y1 } = boundsOf(formOf(shape));
    const { data } = await http.POST("/tasks/{task_id}/predict", {
      params: { path: { task_id: this.video.taskId } },
      body: {
        model_connection_id: this.video.modelId,
        task: "track",
        prompt: { points: [], box: [x0, y0, x1 - x0, y1 - y0], frame: from, track_to: to },
        class_ids: [classId],
      },
      signal,
    });
    const found: Schemas["AnnotationIn"] | undefined = data?.annotations[0];
    return found && "keyframes" in found.data ? (found.data as unknown as Track) : null;
  }

  /** What was found after a frame, as what the label is made of. */
  private keyframesIn(track: Track, kind: Form["kind"], from: number, to: number): Keyframe[] {
    const way = to < from ? -1 : 1;
    const isInside = ({ frame }: Keyframe) => (frame - from) * way > 0 && (to - frame) * way >= 0;
    return track.keyframes
      .filter(isInside)
      .toSorted((a, b) => (a.frame - b.frame) * way)
      .flatMap((k) => {
        const shape = this.as(kind, k.shape);
        return shape ? [{ ...k, shape }] : [];
      });
  }

  private as(kind: Form["kind"], shape: TrackShape): TrackShape | null {
    const form = formOf(shape);
    if (form.kind === kind) return shape;
    if (kind === "mask") return toMask(form, this.video.width, this.video.height);
    if (kind === "polygon") return toPolygon(form);
    const { x0, y0, x1, y1 } = boundsOf(form);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
}

const formOf = (shape: TrackShape): Form => {
  const kind = "counts" in shape ? "mask" : "rings" in shape ? "polygon" : "bbox";
  return { kind, data: shape as ShapeData };
};
