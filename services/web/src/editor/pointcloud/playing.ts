/** Goes through the scans of a drive or the slices of a scan, with the buttons and keys of a video. */
import { createStore } from "zustand/vanilla";
import type { Track } from "../types";
import type { Playback, PlayerState } from "../video/player";

const CALM = 250; // ms between updates of the panels while playing

/** Where the pictures come from. */
export interface Source<Picture> {
  readonly fps: number;
  readonly count: number;
  readonly first: { readonly frame: number };
  /** One that is there already. */
  ready(frame: number): Picture | undefined;
  scan(frame: number): Promise<Picture>;
  /** Loads those that come next. */
  ahead(frame: number, way: 1 | -1): unknown;
  open(track: Track): Track;
  close(track: Track): Track;
}

export class ScanPlayer<Picture> implements Playback {
  readonly store = createStore<PlayerState>()(() => ({
    frame: -1,
    calm: -1,
    playing: false,
    rate: 1,
    muted: true,
    waiting: false,
    failed: false,
    moment: null,
    loop: null,
  }));
  /** X and T are taken: they swap the ends of a box, and look from above. */
  readonly keys: Readonly<Record<string, string>> = { x: "h", t: "shift+t" };
  readonly fps: number;
  readonly count: number;
  /** Shows a scan. Called in the moment in which the frame number changes. */
  onScan: ((frame: number, picture: Picture) => void) | null = null;

  private wanted: number;
  private way: 1 | -1 = 1;
  private busy = false;
  private gone = false;
  private tick = 0;
  private calmAt = 0;
  private holding = false;
  private usual = 1;

  constructor(
    readonly scans: Source<Picture>,
    keys?: Readonly<Record<string, string>>,
  ) {
    if (keys) this.keys = keys;
    this.fps = scans.fps;
    this.count = scans.count;
    this.wanted = scans.first.frame;
  }

  destroy(): void {
    this.gone = true;
    cancelAnimationFrame(this.tick);
    this.onScan = null;
  }

  get state(): PlayerState {
    return this.store.getState();
  }

  set(part: Partial<PlayerState>): void {
    this.store.setState(part);
  }

  get at(): number {
    return this.wanted;
  }

  open(track: Track): Track {
    return this.scans.open(track);
  }
  close(track: Track): Track {
    return this.scans.close(track);
  }

  // --- Going somewhere -----------------------------------------------------------------------

  goto(frame: number): void {
    this.halt();
    this.head(frame);
  }

  step(by: number): void {
    this.goto(this.wanted + by);
  }

  private head(frame: number): void {
    const next = Math.max(0, Math.min(this.count - 1, Math.round(frame)));
    if (next !== this.wanted) this.way = next > this.wanted ? 1 : -1;
    this.wanted = next;
    void this.show();
  }

  /** Shows the scan that people want to see by the time it is there. The others are skipped. */
  async show(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (!this.gone && this.state.frame !== this.wanted) {
      const frame = this.wanted;
      let picture = this.scans.ready(frame);
      if (!picture) {
        this.set({ waiting: true });
        try {
          picture = await this.scans.scan(frame);
        } catch {
          if (!this.gone) this.set({ failed: true, waiting: false, playing: false });
          break;
        }
        if (this.gone) return;
        this.set({ waiting: false });
      }
      if (frame !== this.wanted && !this.state.playing) continue;
      this.onScan?.(frame, picture);
      const now = performance.now();
      const calm = !this.state.playing || now - this.calmAt > CALM;
      if (calm) this.calmAt = now;
      this.set({ frame, ...(calm && { calm: frame }), failed: false });
      void this.scans.ahead(frame, this.way);
    }
    this.busy = false;
  }

  retry(): void {
    this.set({ failed: false });
    void this.show();
  }

  // --- Playing ---------------------------------------------------------------------------------

  toggle(): void {
    if (this.state.playing) this.pause();
    else this.play();
  }

  play(rate = this.usual): void {
    this.halt();
    const last = this.count - 1;
    const from = rate > 0 ? (this.wanted >= last ? 0 : this.wanted) : this.wanted || last;
    this.set({ rate, playing: true });
    this.head(from);
    const start = performance.now();
    const tick = (now: number) => {
      const frame = from + ((now - start) / 1000) * this.fps * rate;
      this.head(rate > 0 ? Math.floor(frame) : Math.ceil(frame));
      if (rate > 0 ? frame >= last : frame <= 0) return this.halt();
      this.tick = requestAnimationFrame(tick);
    };
    this.tick = requestAnimationFrame(tick);
  }

  pause(): void {
    if (!this.state.playing) return;
    this.wanted = Math.max(0, this.state.frame);
    this.halt();
  }

  private halt(): void {
    if (!this.state.playing) return;
    cancelAnimationFrame(this.tick);
    this.holding = false;
    this.set({ playing: false, calm: this.state.frame, rate: this.usual });
  }

  /** J and L: play backwards or forwards, and faster each time. */
  shuttle(way: 1 | -1): void {
    const { playing, rate } = this.state;
    const again = playing && Math.sign(rate) === way;
    this.play(way * (again ? Math.min(8, Math.abs(rate) * 2) : 1));
  }

  setRate(rate: number): void {
    this.usual = rate;
    if (this.state.playing) this.play();
    else this.set({ rate });
  }

  /** An arrow key is held down. */
  hold(way: 1 | -1): void {
    if (this.holding || (way > 0 ? this.wanted >= this.count - 1 : this.wanted <= 0)) return;
    this.play(way);
    this.holding = true;
  }

  release(): void {
    if (this.holding) this.pause();
  }

  mute(): void {}
}
