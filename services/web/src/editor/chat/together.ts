/**
 * Plays several videos as one. There is one clock; every video follows it, and the clock stands
 * still while one of them has nothing to show yet. All of them start a loop at the same moment,
 * and a shorter one waits at its last frame.
 */
import { createStore } from "zustand/vanilla";

export const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
const FAR = 0.15; // seconds apart at which a video jumps instead of catching up
const LAST = 0.001; // before the end, where a video still shows its last frame

export interface Playing {
  playing: boolean;
  /** Seconds. */
  time: number;
  duration: number;
  speed: number;
  loop: boolean;
  /** The one that is heard. */
  sound: string | null;
  /** The only one that shows, or all of them. */
  alone: string | null;
  /** Those with a sound track, as far as it is known. */
  heard: readonly string[];
  /** Width by height, once a video has told. */
  ratios: Readonly<Record<string, number>>;
  failed: readonly string[];
}

export class Together {
  readonly store = createStore<Playing>()(() => ({
    playing: false,
    time: 0,
    duration: 0,
    speed: 1,
    loop: true,
    sound: null,
    alone: null,
    heard: [],
    ratios: {},
    failed: [],
  }));
  /** Seconds between two frames, of the video that has the most of them. */
  frame = 1 / 24;
  private readonly videos = new Map<string, HTMLVideoElement>();
  private before = 0;
  private timer = 0;
  private started = false;

  constructor(readonly ids: readonly string[]) {}

  get state(): Playing {
    return this.store.getState();
  }
  private get usable(): HTMLVideoElement[] {
    return [...this.videos].flatMap(([id, v]) => (this.state.failed.includes(id) ? [] : [v]));
  }

  /** Takes a video in. Returns how to let go of it. */
  add(id: string, video: HTMLVideoElement, autoplay: boolean): () => void {
    this.videos.set(id, video);
    const known = () => {
      const { videoWidth, videoHeight } = video;
      this.store.setState((s) => ({
        duration: Math.max(...this.usable.map((v) => v.duration || 0)),
        ratios: { ...s.ratios, [id]: videoWidth / videoHeight || 16 / 9 },
      }));
      if (autoplay && !this.started && this.ready()) {
        this.started = true;
        this.play();
      }
    };
    const failed = () => {
      this.store.setState((s) => ({ failed: [...s.failed, id] }));
      if (autoplay && !this.started && this.usable.length && this.ready()) known();
    };
    // A video takes one jump at a time. The newest place that was asked for wins.
    const arrived = () => {
      if (!this.state.playing && this.apart(video) > LAST) this.follow(video);
    };
    video.addEventListener("loadedmetadata", known);
    video.addEventListener("error", failed);
    video.addEventListener("seeked", arrived);
    if (video.readyState > 0) known();
    if (video.error) failed();
    const stop = this.measure(video);
    return () => {
      stop();
      video.removeEventListener("loadedmetadata", known);
      video.removeEventListener("error", failed);
      video.removeEventListener("seeked", arrived);
      this.videos.delete(id);
      if (this.videos.size) return;
      cancelAnimationFrame(this.timer);
      this.started = false;
      this.store.setState({ playing: false });
    };
  }

  private ready(): boolean {
    return this.usable.length + this.state.failed.length === this.ids.length;
  }

  /** Learns how long a frame is from those that were shown, as files do not say it. */
  private measure(video: HTMLVideoElement): () => void {
    if (!("requestVideoFrameCallback" in video)) return () => {};
    let last = -1;
    let handle = 0;
    const seen: number[] = [];
    const shown = (_: number, { mediaTime }: { mediaTime: number }) => {
      const passed = mediaTime - last;
      last = mediaTime;
      if (passed > 0.004 && passed < 0.2) seen.push(passed);
      if (seen.length >= 12) {
        const one = seen.sort((a, b) => a - b)[2]!; // some frames are left out while it plays
        this.frame = Math.min(this.measured ? this.frame : 1, one);
        this.measured = true;
        return;
      }
      handle = video.requestVideoFrameCallback(shown);
    };
    handle = video.requestVideoFrameCallback(shown);
    return () => video.cancelVideoFrameCallback(handle);
  }
  private measured = false;

  private place(video: HTMLVideoElement): number {
    return Math.max(0, Math.min(this.state.time, (video.duration || 0) - LAST));
  }
  private apart(video: HTMLVideoElement): number {
    return Math.abs(video.currentTime - this.place(video));
  }
  private follow(video: HTMLVideoElement): void {
    if (!video.seeking) video.currentTime = this.place(video);
  }

  private readonly tick = (now: number): void => {
    this.timer = requestAnimationFrame(this.tick);
    const passed = Math.min(now - this.before, 100) / 1000;
    this.before = now;
    const { duration, loop, speed } = this.state;
    const videos = this.usable;
    const waits = videos.some(
      (v) => v.seeking || (v.readyState < 3 && this.apart(v) < 1 && !v.ended),
    );
    if (waits) {
      for (const v of videos) if (!v.paused) v.pause();
      return;
    }
    const time = this.state.time + passed * speed;
    if (time >= duration) {
      this.store.setState({ time: loop ? 0 : duration });
      for (const v of videos) this.follow(v);
      if (!loop) this.pause();
      return;
    }
    this.store.setState({ time });
    for (const v of videos) this.keepUp(v, speed);
    this.listen();
  };

  private keepUp(video: HTMLVideoElement, speed: number): void {
    const place = this.place(video);
    if (place < this.state.time) return video.pause(); // it is shorter, and at its end
    const late = place - video.currentTime;
    if (Math.abs(late) > FAR * Math.max(1, speed)) return this.follow(video);
    const rate = speed * (Math.abs(late) < 0.02 ? 1 : 1 + Math.max(-0.2, Math.min(0.2, late * 2)));
    if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
    if (video.paused) void video.play().catch(() => this.pause());
  }

  /** Browsers do not say whether there is sound, but count what they decoded of it. */
  private listen(): void {
    const heard = [...this.videos].filter(([, v]) => {
      const about = v as { mozHasAudio?: boolean; webkitAudioDecodedByteCount?: number };
      return about.mozHasAudio || (about.webkitAudioDecodedByteCount ?? 0) > 0;
    });
    if (heard.length !== this.state.heard.length)
      this.store.setState({ heard: heard.map(([id]) => id) });
  }

  play(): void {
    if (this.state.playing || !this.usable.length) return;
    if (this.state.time >= this.state.duration - LAST) this.seek(0);
    this.store.setState({ playing: true });
    this.before = performance.now();
    this.timer = requestAnimationFrame(this.tick);
  }
  pause(): void {
    cancelAnimationFrame(this.timer);
    this.store.setState({ playing: false });
    for (const v of this.usable) {
      v.pause();
      this.follow(v);
    }
  }
  toggle(): void {
    if (this.state.playing) this.pause();
    else this.play();
  }

  seek(time: number): void {
    this.store.setState({ time: Math.max(0, Math.min(time, this.state.duration)) });
    for (const v of this.usable) this.follow(v);
  }
  /** Single frames: to the middle of one, so that rounding never shows its neighbor. */
  step(frames: number): void {
    if (this.state.playing) this.pause();
    const at = Math.floor(this.state.time / this.frame + 0.01) + frames;
    const last = Math.ceil(this.state.duration / this.frame) - 1;
    this.seek((Math.max(0, Math.min(at, last)) + 0.5) * this.frame);
  }

  setSpeed(speed: number): void {
    this.store.setState({ speed });
  }
  setLoop(loop: boolean): void {
    this.store.setState({ loop });
  }
  hear(sound: string | null): void {
    this.store.setState({ sound });
    for (const [id, v] of this.videos) v.muted = id !== sound;
  }
  /** Shows one of them alone, or all again when it is alone already. */
  show(id: string): void {
    this.store.setState((s) => ({ alone: s.alone === id || !this.ids.includes(id) ? null : id }));
  }
}

/**
 * What makes videos of these shapes largest: how many columns, how wide each video is, and whether
 * its letter stands beside it, which is best where there is little height, or above it.
 */
export function arrange(
  ratios: readonly number[],
  room: { width: number; height: number },
  { gap, above, beside }: { gap: number; above: number; beside: number },
): { columns: number; width: number; isBeside: boolean } {
  let best = { columns: 1, width: 0, isBeside: false };
  const flattest = Math.min(...ratios);
  for (let columns = 1; columns <= ratios.length; columns++) {
    const rows = Math.ceil(ratios.length / columns);
    const wide = (room.width - gap * (columns - 1)) / columns;
    const high = (room.height - gap * (rows - 1)) / rows;
    for (const isBeside of [false, true]) {
      const most = isBeside
        ? Math.min(wide - beside, high * flattest)
        : Math.min(wide, (high - above) * flattest);
      const width = Math.max(0, Math.floor(most));
      if (width > best.width) best = { columns, width, isBeside };
    }
  }
  return best;
}
