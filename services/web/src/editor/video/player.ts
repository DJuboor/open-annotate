/**
 * Plays a video and always knows which frame is on screen.
 *
 * A video element says when it shows a new frame, but by the time that is drawn it may already
 * show the next one. So each frame is taken out of the element together with its own time, and
 * the picture, the labels and the frame number change in the same moment.
 *
 * Seeking takes time. Only one seek runs at once, and then the next goes to where people want to
 * be by then. Everything in between is skipped, so holding a key never falls behind.
 */
import { createStore } from "zustand/vanilla";
import { prepare, prepared } from "../ahead";
import type { Track } from "../types";

export interface PlayerState {
  /** The frame on screen; -1 before there is one. */
  frame: number;
  /** The same, but while playing only a few times a second. For panels, which are slow to draw. */
  calm: number;
  playing: boolean;
  /** How fast it plays. Negative goes backwards. */
  rate: number;
  muted: boolean;
  /** The video does not arrive as fast as it is needed. */
  waiting: boolean;
  failed: boolean;
  /** Where a moment starts that has no end yet. */
  moment: { class_id: string; frame: number } | null;
  /** What plays again and again. */
  loop: Loop | null;
}

export interface Loop {
  from: number;
  to: number;
  /**
   * The frame that this is about, when it is a moment in a longer video. What people say while it
   * plays is about that frame, and it is on screen again when it stops.
   */
  about: number | null;
}

/** What the timeline, its buttons and its keys need. The scans of a drive are played by drive.ts. */
export type Playback = Pick<
  Player,
  | "store"
  | "state"
  | "at"
  | "fps"
  | "count"
  | "goto"
  | "step"
  | "set"
  | "toggle"
  | "play"
  | "pause"
  | "shuttle"
  | "hold"
  | "release"
  | "setRate"
  | "mute"
  | "open"
  | "close"
  | "keys"
> &
  // Scans come too rarely to understand a movement from a second and a half of them.
  Partial<Pick<Player, "loopAround">>;

export const RATES = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 4, 8];
const CALM = 250; // ms between updates of the panels while playing
const AROUND = 1.5; // seconds before and after a frame that show what happens in it
const LATE = 200; // ms after a seek in which its frame must have come
const MUTED = "oa-video-muted";
const CANVAS_FRAMES = typeof VideoFrame !== "undefined";

function elementFor(url: string): HTMLVideoElement {
  const video = document.createElement("video");
  video.preload = "auto";
  video.playsInline = true;
  video.disablePictureInPicture = true;
  // Without this, the pixels of a video from another host could not be read. Some buckets do
  // not allow it; those are tried again without.
  video.crossOrigin = "anonymous";
  video.src = url;
  return video;
}

export class Player {
  readonly video: HTMLVideoElement;
  readonly store = createStore<PlayerState>()(() => ({
    frame: -1,
    calm: -1,
    playing: false,
    rate: 1,
    muted: localStorage.getItem(MUTED) === "yes",
    waiting: true,
    failed: false,
    moment: null,
    loop: null,
  }));
  /** Other keys than usual for what is done with tracks. */
  readonly keys: Readonly<Record<string, string>> = {};
  /** Draws a frame. Called in the moment in which the frame number changes. */
  onFrame: ((frame: number, picture: CanvasImageSource) => void) | null = null;

  private picture: VideoFrame | null = null;
  /** The frame that a running seek goes to, and whether the element says that it is there. */
  private target: number | null = null;
  private landed = false;
  /** Where to go once the running seek is done. */
  private wanted: number | null = null;
  private late: ReturnType<typeof setTimeout> | undefined;
  private reverse = 0;
  private holding = false;
  /** A new address was asked for, and no frame came from it yet. */
  private renewed = false;
  /** The speed that people chose. Holding a key or J and L change it only for a moment. */
  private usual = 1;
  private readonly stop = new AbortController();

  constructor(
    public url: string,
    readonly fps: number,
    readonly count: number,
    first: number,
    /** Gets a new address when the old one expired. */
    readonly renew: () => Promise<string | null>,
  ) {
    const ready = prepared<HTMLVideoElement>("video", url);
    this.video = ready ?? elementFor(url);
    const { video } = this;
    video.muted = this.state.muted;
    const on = (name: string, act: () => void) =>
      video.addEventListener(name, act, { signal: this.stop.signal });
    on("seeked", this.land);
    on("ended", () => {
      const { loop } = this.state;
      if (!loop || !this.state.playing) return this.pause();
      this.again(loop);
      void video.play();
    });
    on("waiting", () => this.set({ waiting: true }));
    for (const name of ["canplay", "playing", "seeked"])
      on(name, () => this.set({ waiting: false }));
    on("error", this.fail);
    video.requestVideoFrameCallback(this.arrive);
    this.wanted = this.clamp(first);
    on("loadeddata", this.next);
    if (video.error) void this.fail();
    else this.next(); // it may be there already
  }

  /** Loads the beginning of a video that comes next. */
  static prepare(url: string): void {
    prepare(
      "video",
      url,
      () => elementFor(url),
      (video) => {
        video.removeAttribute("src");
        video.load();
      },
    );
  }

  destroy(): void {
    this.stop.abort();
    clearTimeout(this.late);
    cancelAnimationFrame(this.reverse);
    this.onFrame = null;
    this.video.removeAttribute("src");
    this.video.load();
    this.video.remove();
    this.picture?.close();
  }

  get state(): PlayerState {
    return this.store.getState();
  }

  set(part: Partial<PlayerState>): void {
    this.store.setState(part);
  }

  /** The frame people asked for, a moment before it is on screen. */
  get at(): number {
    return this.state.loop?.about ?? this.wanted ?? this.target ?? Math.max(0, this.state.frame);
  }

  /** A track as its positions compare over time, and as it is saved. In a video both are pixels. */
  open(track: Track): Track {
    return track;
  }
  close(track: Track): Track {
    return track;
  }

  private clamp(frame: number): number {
    return Math.max(0, Math.min(this.count - 1, Math.round(frame)));
  }

  // --- Going somewhere -----------------------------------------------------------------------

  goto(frame: number): void {
    this.halt();
    if (this.state.loop?.about != null) this.set({ loop: null });
    this.head(frame);
  }

  step(by: number): void {
    this.goto(this.at + by);
  }

  private head(frame: number): void {
    this.wanted = this.clamp(frame);
    this.next();
  }

  private readonly next = (): void => {
    if (this.target !== null || this.wanted === null || this.video.readyState < 1) return;
    const { wanted } = this;
    this.wanted = null;
    if (wanted !== this.state.frame) this.seek(wanted);
    else if (!this.state.playing) this.set({ calm: wanted });
  };

  private seek(frame: number): void {
    this.target = frame;
    this.landed = false;
    this.video.currentTime = (frame + 0.5) / this.fps;
  }

  /** The seek is over. Its frame is mostly there already, but may come a moment later. */
  private readonly land = (): void => {
    if (this.target === null) return;
    this.landed = true;
    const start = this.video.currentTime - 0.5 / this.fps;
    this.take(start, true);
    clearTimeout(this.late);
    if (this.target !== null) this.late = setTimeout(() => this.take(start), LATE);
  };

  // --- Frames ----------------------------------------------------------------------------------

  private readonly arrive = (_: number, { mediaTime }: VideoFrameCallbackMetadata): void => {
    if (this.stop.signal.aborted) return;
    this.video.requestVideoFrameCallback(this.arrive);
    // Firefox can name a time that is still to come.
    this.take(Math.min(mediaTime, this.video.currentTime));
  };

  /**
   * Shows what plays at this moment. When a video starts, Chromium tells of its first frames only
   * after a quarter of a second, in which the cameras of a recording would stand still.
   */
  look(): void {
    if (this.state.playing && this.target === null) this.take(0, true);
  }

  /**
   * When a picture belongs, if it says so. In Chromium it does. In Safari it always says 0, and in
   * Firefox whole seconds as if they were microseconds.
   */
  private timeOf(picture: VideoFrame | null): number | null {
    const time = (picture?.timestamp ?? 0) / 1e6;
    return time > 0 && Math.abs(time - this.video.currentTime) < 0.9 ? time : null;
  }

  /**
   * Takes the frame out of the video and shows it.
   *
   * @param time When it starts, or a moment while it is shown, for pictures that do not say so.
   * @param strict Only if it says when it belongs: for the running seek, or as one that is new.
   */
  private take(time: number, strict = false): void {
    let picture: VideoFrame | null = null;
    try {
      if (CANVAS_FRAMES) picture = new VideoFrame(this.video);
    } catch {
      // Not loaded yet, or from a host that does not let its pixels be read.
    }
    if (this.video.readyState < 2) return picture?.close();
    const own = this.timeOf(picture);
    if (strict && own === null) return picture?.close();
    const n = this.clamp(Math.floor((own ?? time) * this.fps + 0.4));
    const { target } = this;
    const { frame, playing } = this.state;
    const expected =
      target !== null
        ? n === target || (this.landed && !strict)
        : strict
          ? n !== frame
          : playing || (frame < 0 && n === (this.wanted ?? n));
    if (!expected) return picture?.close();
    const { loop, rate } = this.state;
    if (loop && playing && rate > 0 && target === null) {
      if (n >= loop.to) this.again(loop);
      if (n > loop.to) return picture?.close();
    }
    const before = this.picture;
    this.picture = picture;
    this.onFrame?.(n, picture ?? this.video);
    before?.close();
    const now = performance.now();
    const calm = !playing || now - this.calmAt > CALM;
    if (calm) this.calmAt = now;
    this.set(calm ? { frame: n, calm: loop?.about ?? n } : { frame: n });
    this.renewed = false;
    if (target !== null) {
      clearTimeout(this.late);
      this.target = null;
      this.next();
    }
  }
  private calmAt = 0;

  // --- Playing ---------------------------------------------------------------------------------

  toggle(): void {
    if (this.state.playing) this.pause();
    else this.play();
  }

  play(rate = this.usual): void {
    if (this.state.failed) return;
    if (this.state.playing && this.state.rate > 0 && rate > 0) {
      this.video.playbackRate = rate;
      return this.set({ rate });
    }
    this.halt();
    this.set({ rate, playing: true });
    if (rate < 0) return this.playBack(-rate);
    const { loop } = this.state;
    const from = loop?.about != null ? loop.from : this.at >= this.count - 1 ? 0 : this.at;
    this.wanted = this.target = null;
    // From the start of the frame on screen, or the element would begin with the one after it.
    if (from !== this.state.frame) this.video.currentTime = (from + 0.5) / this.fps;
    this.video.playbackRate = rate;
    this.video.muted = this.state.muted || this.holding;
    this.video.play().catch(() => this.video.paused && this.set({ playing: false }));
  }

  /** What happens around this frame, again and again until the next time. */
  loopAround(): void {
    if (this.state.loop?.about != null) return this.pause();
    const about = this.at;
    this.halt();
    const reach = Math.round(AROUND * this.fps);
    const loop = { from: this.clamp(about - reach), to: this.clamp(about + reach), about };
    this.set({ loop });
    this.play();
  }

  private again({ from }: Loop): void {
    if (!this.video.seeking) this.video.currentTime = (from + 0.5) / this.fps;
  }

  /** Browsers play only forwards, so going back is one seek after the other. */
  private playBack(rate: number): void {
    const [start, from] = [performance.now(), this.at || this.count - 1];
    const tick = (now: number) => {
      const frame = from - ((now - start) / 1000) * this.fps * rate;
      if (frame <= 0) return this.goto(0);
      this.head(frame);
      this.reverse = requestAnimationFrame(tick);
    };
    this.reverse = requestAnimationFrame(tick);
  }

  pause(): void {
    if (!this.state.playing) return;
    const { frame, loop } = this.state;
    if (loop?.about != null) return this.goto(loop.about);
    this.halt();
    // The element is often a frame further than what was seen last. Stay with what was seen.
    this.wanted = null;
    if (this.target === null) this.seek(frame);
  }

  private halt(): void {
    if (!this.state.playing) return;
    cancelAnimationFrame(this.reverse);
    this.video.pause();
    this.holding = false;
    this.set({ playing: false, calm: this.state.frame, rate: this.usual });
  }

  /** J and L: play backwards or forwards, and faster each time. */
  shuttle(way: 1 | -1): void {
    this.leaveLoop();
    const { playing, rate } = this.state;
    const again = playing && Math.sign(rate) === way;
    this.play(way * (again ? Math.min(8, Math.abs(rate) * 2) : 1));
  }

  setRate(rate: number): void {
    this.usual = rate;
    if (this.state.playing) this.play();
    else this.set({ rate });
  }

  /**
   * An arrow key is held down. Forwards it plays, silently, because that shows every frame;
   * backwards it seeks as fast as the video allows.
   */
  hold(way: 1 | -1): void {
    if (way < 0) return this.step(-1);
    if (this.holding || this.at >= this.count - 1) return;
    this.leaveLoop();
    this.halt();
    this.holding = true;
    this.play(1);
  }

  private leaveLoop(): void {
    if (this.state.loop?.about != null) this.goto(this.state.loop.about);
  }

  release(): void {
    if (this.holding) this.pause();
  }

  mute(muted: boolean): void {
    this.video.muted = muted;
    localStorage.setItem(MUTED, muted ? "yes" : "no");
    this.set({ muted });
  }

  // --- When it cannot be loaded ----------------------------------------------------------------

  private readonly fail = async (): Promise<void> => {
    const { video } = this;
    const frame = this.at;
    this.halt();
    this.target = null;
    if (video.crossOrigin !== null && this.state.frame < 0) {
      video.crossOrigin = null;
    } else {
      // Links to files stop working after an hour or two, and people work longer than that.
      const url = this.renewed ? null : await this.renew().catch(() => null);
      if (this.stop.signal.aborted) return;
      if (!url) {
        this.wanted = frame;
        return this.set({ failed: true, waiting: false });
      }
      this.renewed = true;
      this.url = url;
    }
    this.wanted = frame;
    video.src = this.url;
    if (frame === this.state.frame) this.seek(frame);
  };

  retry(): void {
    this.set({ failed: false, waiting: true });
    this.renewed = false;
    void this.fail();
  }
}
