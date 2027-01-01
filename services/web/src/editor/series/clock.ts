/**
 * The cameras beside a recording, on one clock with its cursor. Every camera shows the frame that
 * was on screen at a time, whatever its rate is and whenever it began to film.
 *
 * While they play, the first camera that films is the clock: the cursor follows it, and the others
 * play a little faster or slower to stay with it. Where none films, time goes on by itself.
 */
import { createStore } from "zustand/vanilla";
import { http, type Schemas } from "@/api/client";
import { Player } from "../video/player";
import type { Plot } from "./plot";

export type Beside = Schemas["BesideView"];
/** Why a camera shows nothing at a time. */
export type Missing = "before" | "after" | null;

export interface CamerasState {
  playing: boolean;
  rate: number;
  /** The one that somebody made large. */
  large: number | null;
  missing: readonly Missing[];
  failed: readonly boolean[];
}

export const RATES = [0.25, 0.5, 1, 2, 4];
const LOST = 250; // ms from which a camera jumps to where the others are
const CLOSE = 12; // ms that nobody sees
const HURRY = 0.25; // how much faster a camera plays at most to catch up
const EXACT = 1e-3; // frames by which a time is rounded

/** The frame of a camera at a time of the recording, which can be before its first one. */
export const frameAt = (
  { at_ms, fps }: { at_ms?: number | null; fps?: number | null },
  ms: number,
): number => Math.floor(((ms - (at_ms ?? 0)) * (fps ?? 1)) / 1000 + EXACT);

export class Camera {
  readonly canvas = document.createElement("canvas");
  readonly player: Player | null = null;
  readonly at_ms: number;
  readonly fps: number;
  readonly count: number;

  constructor(
    readonly view: Beside,
    renew: () => Promise<string | null>,
    onFail: (failed: boolean) => void,
  ) {
    this.at_ms = view.at_ms ?? 0;
    this.fps = view.fps ?? 25;
    this.count = view.frame_count ?? 0;
    this.canvas.width = view.width ?? 640;
    this.canvas.height = view.height ?? 480;
    this.canvas.ariaHidden = "true";
    if (!view.url || !this.count) return;
    const ctx = this.canvas.getContext("2d")!;
    const player = new Player(view.url, this.fps, this.count, 0, renew);
    player.video.muted = true; // several at once would be noise, and browsers start silent ones
    player.onFrame = (_, picture) =>
      ctx.drawImage(picture, 0, 0, this.canvas.width, this.canvas.height);
    player.store.subscribe(({ failed }, before) => failed !== before.failed && onFail(failed));
    this.player = player;
  }

  /** A recording mostly ends with its last frame, which still shows then. */
  frameAt(ms: number): number {
    const frame = frameAt(this, ms);
    return frame === this.count ? frame - 1 : frame;
  }
  /** When a frame begins, in the time of the recording. */
  timeOf(frame: number): number {
    return this.at_ms + (frame * 1000) / this.fps;
  }
  missingAt(ms: number): Missing {
    const frame = this.frameAt(ms);
    return frame < 0 ? "before" : frame >= this.count ? "after" : null;
  }
  get isRunning(): boolean {
    return this.player?.state.playing ?? false;
  }
  /** The time in the recording that it shows while it plays. */
  get time(): number {
    return this.at_ms + this.player!.video.currentTime * 1000;
  }
  begin(ms: number, rate: number): void {
    const frame = this.frameAt(ms);
    if (!this.player || frame >= this.count - 1) return; // from its last frame it would begin anew
    this.player.goto(frame);
    this.player.play(rate);
  }
}

export class Cameras {
  readonly all: Camera[];
  readonly store = createStore<CamerasState>()(() => ({
    playing: false,
    rate: 1,
    large: null,
    missing: [],
    failed: [],
  }));
  /** Those on screen. On a phone that is one, and the others rest. */
  private shown: ReadonlySet<number>;
  private tick = 0;
  /** Where the clock was last, to go on from there and to see that somebody moved the cursor. */
  private last = { clock: 0, time: 0 };
  /** What was looked at last: the cursor, or the pointer over the channels. */
  private seen: { now: number; pointer: number | null } = { now: -1, pointer: null };
  private aimed = 0;
  private readonly forget: () => void;

  constructor(
    private readonly plot: Plot,
    beside: readonly Beside[],
  ) {
    const { session } = plot;
    const renew = async (i: number) => {
      const { data } = await http.GET("/tasks/{task_id}", {
        params: {
          path: { task_id: session.state.workspace.task.id },
          query: { stage: session.stage },
        },
      });
      return data?.item.beside?.[i]?.url ?? null;
    };
    this.all = beside.map(
      (view, i) =>
        new Camera(
          view,
          () => renew(i),
          (failed) =>
            this.store.setState((s) => ({
              failed: this.all.map((_, k) => (k === i ? failed : !!s.failed[k])),
            })),
        ),
    );
    this.shown = new Set(beside.keys());
    this.forget = plot.onFrame(this.follow);
  }

  destroy(): void {
    cancelAnimationFrame(this.tick);
    this.forget();
    for (const { player } of this.all) player?.destroy();
  }

  get state(): CamerasState {
    return this.store.getState();
  }

  private get active(): Camera[] {
    return this.all.filter((_, i) => this.shown.has(i));
  }

  /** Shows only some of them. The others do not use up the phone. */
  show(shown: Iterable<number>): void {
    this.shown = new Set(shown);
    this.all.forEach((c, i) => {
      if (!this.shown.has(i)) c.player?.pause();
    });
    if (!this.state.playing) this.aim(this.aimed);
  }

  enlarge(i: number): void {
    if (this.all[i]) this.store.setState((s) => ({ large: s.large === i ? null : i }));
  }

  // --- While nothing plays: what is pointed at, or else the cursor ------------------------------

  private readonly follow = (): void => {
    if (this.state.playing || !this.plot.copy) return;
    const { now, pointer } = this.plot;
    const { seen } = this;
    if (now === seen.now && pointer === seen.pointer) return;
    // A pointer that rests does not hold the cameras back when the cursor goes somewhere.
    const at = now !== seen.now ? now : (pointer ?? now);
    this.seen = { now, pointer };
    this.aim(at);
  };

  private aim(ms: number): void {
    this.aimed = ms;
    this.tellMissing(ms);
    for (const camera of this.active) {
      const frame = camera.frameAt(ms);
      if (frame < 0 || frame >= camera.count) continue;
      if (camera.player && (camera.player.at !== frame || camera.isRunning))
        camera.player.goto(frame);
    }
  }

  private tellMissing(ms: number): void {
    const missing = this.all.map((c) => c.missingAt(ms));
    if (missing.some((m, i) => m !== this.state.missing[i])) this.store.setState({ missing });
  }

  // --- Playing -----------------------------------------------------------------------------------

  toggle(): void {
    if (this.state.playing) this.pause();
    else this.play();
  }

  play(): void {
    const { plot } = this;
    if (!plot.duration || this.state.playing) return;
    if (plot.now >= plot.duration - 1) plot.seek(0);
    this.store.setState({ playing: true });
    this.startFrom(plot.now);
    this.tick = requestAnimationFrame(this.run);
  }

  private startFrom(ms: number): void {
    this.last = { clock: performance.now(), time: ms };
    for (const camera of this.active) {
      if (camera.missingAt(ms) === null) camera.begin(ms, this.state.rate);
      else camera.player?.pause();
    }
  }

  private readonly run = (clock: number): void => {
    if (!this.state.playing) return;
    this.tick = requestAnimationFrame(this.run);
    const { plot, last } = this;
    const { rate } = this.state;
    if (Math.abs(plot.now - last.time) > EXACT) this.startFrom(plot.now); // moved by somebody
    const filming = this.active.filter((c) => c.player && c.missingAt(last.time) === null);
    const lead = filming.find((c) => c.isRunning && !c.player!.state.waiting);
    const isHeld = !lead && filming.some((c) => c.isRunning); // none of them has arrived yet
    const passed = Math.max(0, clock - last.clock) * rate;
    const time = lead
      ? Math.max(last.time, lead.time) // the picture that it began with may have begun before
      : isHeld
        ? last.time
        : last.time + passed;
    plot.seek(time);
    this.last = { clock, time: plot.now };
    this.tellMissing(plot.now);
    plot.session.activity.touch();
    if (plot.now >= plot.duration) return this.pause();
    for (const camera of this.active) {
      if (camera !== lead) this.keepUp(camera, plot.now, rate);
      camera.player?.look();
    }
  };

  /** Starts a camera that begins to film, stops one that is over, and holds the others together. */
  private keepUp(camera: Camera, ms: number, rate: number): void {
    const { player } = camera;
    if (!player || player.state.failed) return;
    if (camera.missingAt(ms) !== null) {
      if (camera.isRunning) player.pause();
      return;
    }
    if (!camera.isRunning) return camera.begin(ms, rate);
    if (player.state.waiting || player.video.seeking) return;
    const behind = ms - camera.time;
    if (Math.abs(behind) > LOST * Math.max(1, rate)) return camera.begin(ms, rate);
    const hurry = Math.max(-HURRY, Math.min(HURRY, behind / LOST));
    const wanted = Math.abs(behind) < CLOSE ? rate : rate * (1 + hurry);
    if (Math.abs(player.video.playbackRate - wanted) > 0.02) player.video.playbackRate = wanted;
  }

  pause(): void {
    if (!this.state.playing) return;
    cancelAnimationFrame(this.tick);
    this.store.setState({ playing: false });
    const { plot } = this;
    for (const { player } of this.all) player?.pause();
    this.seen = { now: plot.now, pointer: plot.pointer };
    this.aim(plot.now);
  }

  /** One frame on or back, of the large camera or the first that films there. */
  step(by: number): void {
    this.pause();
    const { plot } = this;
    const { large } = this.state;
    const order = large === null ? this.active : [this.all[large]!, ...this.active];
    const camera = order.find((c) => c.count && c.missingAt(plot.now) === null);
    if (!camera) return plot.skip(by, "sample");
    plot.seek(camera.timeOf(camera.frameAt(plot.now) + by));
  }

  setRate(rate: number): void {
    this.store.setState({ rate });
    for (const camera of this.active) if (camera.isRunning) camera.player!.play(rate);
  }
  /** Half or double the speed. */
  faster(by: 1 | -1): void {
    const next = RATES[RATES.indexOf(this.state.rate) + by];
    if (next) this.setRate(next);
  }
}
