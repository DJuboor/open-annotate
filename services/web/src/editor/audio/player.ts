/** Plays the recording: all of it, or one part, once or again and again. */
import { OwnPlayer } from "./own";
import type { Sound } from "./samples";
import type { Band, Range } from "./segments";

const [SLOWEST, FASTEST] = [0.5, 4]; // that browsers play well
/** Beyond these speeds the pitch changes with them, so that bats and whales can be heard. */
export const shiftsPitch = (rate: number): boolean => rate < SLOWEST || rate > FASTEST;

export class Player {
  private readonly audio = new Audio();
  private speed = 1;
  private only: Band | null = null;
  /** For what the audio element cannot play. */
  private own: OwnPlayer | null = null;
  /** The part that plays. Playing stops at its end. */
  private part: Range | null = null;
  /** The part starts again when it ends. */
  loop = false;
  /** Made when somebody listens to one channel alone for the first time. */
  private mixer: { context: AudioContext; channels: GainNode[] } | null = null;

  constructor(
    url: string,
    private readonly on: {
      change: () => void;
      ready: () => void;
      failed: (error: unknown) => void;
      /** The samples, when they are needed to play. */
      sound: () => Promise<Sound>;
    },
  ) {
    const { audio } = this;
    audio.preload = "auto";
    audio.preservesPitch = true;
    audio.src = url;
    for (const event of ["play", "pause", "ended", "seeked", "ratechange"])
      audio.addEventListener(event, on.change);
    audio.addEventListener("loadedmetadata", on.ready);
    audio.addEventListener("error", () => audio.error && on.failed(audio.error));
    // Hidden tabs draw no frames but go on playing.
    audio.addEventListener("timeupdate", this.stopAtEnd);
  }

  destroy(): void {
    this.audio.pause();
    this.own?.destroy();
    void this.mixer?.context.close();
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  get playing(): boolean {
    return !!this.own?.playing || (!this.audio.paused && !this.audio.ended);
  }
  /** Where it is, in ms. */
  get now(): number {
    return this.own?.playing ? this.own.now : this.audio.currentTime * 1000;
  }
  /** Length in ms, once known. */
  get duration(): number {
    return Number.isFinite(this.audio.duration) ? this.audio.duration * 1000 : 0;
  }

  set rate(rate: number) {
    const possible = Math.max(SLOWEST, Math.min(FASTEST, rate));
    this.audio.defaultPlaybackRate = possible;
    this.audio.playbackRate = possible;
    this.change(() => {
      this.speed = rate;
    });
  }

  /** The only frequencies that are heard, or null for all. */
  set band(band: Band | null) {
    if (band?.low === this.only?.low && band?.high === this.only?.high) return;
    this.change(() => {
      this.only = band;
    });
  }

  /** Changes how it sounds. What plays goes on with it. */
  private change(make: () => void): void {
    const before = this.playsItself;
    const { playing, now, part } = this;
    make();
    if (!playing || !(before || this.playsItself)) return;
    this.pause();
    this.play(part, now);
  }

  private get playsItself(): boolean {
    return shiftsPitch(this.speed) || this.only !== null;
  }

  /** Lets one channel be heard on both ears, or with null all of them as they are. */
  listenTo(channel: number | null, count: number): void {
    if (channel === null && !this.mixer) return;
    this.mixer ??= this.mix(count);
    for (const [i, { gain }] of this.mixer.channels.entries())
      gain.value = channel === null ? 1 / Math.sqrt(count) : Number(i === channel);
  }

  private mix(count: number): { context: AudioContext; channels: GainNode[] } {
    const { audio } = this;
    // The sound of another host may only be taken apart when it is asked for in this way.
    if (new URL(audio.src).origin !== location.origin) {
      const { currentTime, paused, defaultPlaybackRate } = audio;
      audio.crossOrigin = "anonymous";
      audio.load();
      audio.currentTime = currentTime;
      audio.playbackRate = defaultPlaybackRate;
      if (!paused) this.play(this.part, currentTime * 1000);
    }
    const context = new AudioContext();
    const source = context.createMediaElementSource(audio);
    const splitter = context.createChannelSplitter(count);
    const together = context.createGain();
    together.channelCount = 1;
    together.channelCountMode = "explicit";
    source.connect(splitter);
    together.connect(context.destination);
    const channels = Array.from({ length: count }, (_, i) => {
      const gain = context.createGain();
      splitter.connect(gain, i);
      gain.connect(together);
      return gain;
    });
    return { context, channels };
  }

  seek(ms: number): void {
    if (this.part && (ms < this.part.start || ms >= this.part.end)) this.part = null;
    if (this.own?.playing) return this.play(this.part, ms);
    this.audio.currentTime = ms / 1000;
  }

  /** Plays from where it is, or a part from its beginning. */
  play(part: Range | null = null, from = part?.start): void {
    this.part = part;
    if (this.playsItself) {
      const start = from ?? this.now;
      const end = part?.end ?? this.duration;
      this.audio.pause();
      this.own ??= new OwnPlayer(this.on.change, this.on.failed);
      const { own, speed: rate, only: band } = this;
      const range = { start: start >= end ? (part?.start ?? 0) : start, end };
      void this.on.sound().then((sound) => own.play(range, { sound, rate, band }), this.on.failed);
      return;
    }
    if (from !== undefined) this.audio.currentTime = from / 1000;
    void this.mixer?.context.resume();
    this.audio.play().catch((error: DOMException) => {
      if (error.name !== "AbortError") this.on.failed(error);
    });
  }

  pause(): void {
    if (this.own?.playing) {
      this.audio.currentTime = this.own.now / 1000;
      this.own.stop();
    }
    this.audio.pause();
  }

  /** Called in every frame while it plays. */
  readonly stopAtEnd = (): void => {
    const { part, audio } = this;
    if (this.own?.playing) {
      const end = part?.end ?? this.duration;
      if (this.own.now < end) return;
      if (part && this.loop) return this.play(part, part.start);
      this.own.stop();
      audio.currentTime = end / 1000;
      this.part = null;
      return;
    }
    if (!part || audio.paused || this.now < part.end) return;
    if (this.loop) audio.currentTime = part.start / 1000;
    else {
      audio.pause();
      audio.currentTime = part.end / 1000;
      this.part = null;
    }
  };
}
