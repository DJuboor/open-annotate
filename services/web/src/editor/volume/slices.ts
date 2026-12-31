/** The slices of a scan for whoever shows them: those around the one on screen come first. */
import type { Source } from "../pointcloud/playing";
import type { Track } from "../types";
import type { Slice, Volume } from "./copy";
import type { Screen } from "./screen";

/** So many are unpacked at once. */
const AT_ONCE = 4;

export class Slices implements Source<true> {
  readonly fps: number;
  readonly count: number;
  readonly first: { frame: number };
  /** Another slice can be shown. */
  onSlice: (() => void) | null = null;
  private at: number;
  private busy = 0;
  private readonly asked = new Set<number>();
  private readonly failed = new Set<number>();
  private stop: () => void = () => {};

  constructor(
    readonly volume: Volume,
    private readonly screen: Screen,
    start: number,
  ) {
    const { slices, fps } = volume.header;
    this.count = slices;
    this.fps = fps ?? 20;
    this.at = Math.min(Math.max(start, 0), slices - 1);
    this.first = { frame: this.at };
  }

  /** Loads all slices, from the first one outward. */
  start(): void {
    this.stop = this.volume.loadAll(() => this.more());
    this.more();
  }

  destroy(): void {
    this.stop();
    this.onSlice = null;
    this.busy = AT_ONCE;
  }

  ready(n: number): true | undefined {
    return this.screen.has(n) || undefined;
  }

  async scan(n: number): Promise<true> {
    this.at = n;
    this.show(n, await this.volume.slice(n));
    return true;
  }

  ahead(n: number): void {
    this.at = n;
    this.more();
  }

  // Nothing about a slice depends on the others, so what is drawn is what is saved.
  open(track: Track): Track {
    return track;
  }
  close(track: Track): Track {
    return track;
  }

  private show(n: number, slice: Slice): void {
    this.screen.put(n, slice, this.at);
    this.onSlice?.();
  }

  /** Unpacks what has arrived, the nearest first, as far as there is room for it. */
  private more(): void {
    while (this.busy < AT_ONCE) {
      const n = this.next();
      if (n === null) return;
      this.busy += 1;
      this.asked.add(n);
      this.volume
        .slice(n)
        .then((slice) => this.show(n, slice))
        .catch(() => this.failed.add(n))
        .finally(() => {
          this.asked.delete(n);
          this.busy -= 1;
          this.more();
        });
    }
  }

  private next(): number | null {
    const reach =
      this.screen.most >= this.count ? this.count : Math.floor(this.screen.most / 2) - 1;
    for (let far = 0; far <= reach; far++)
      for (const n of [this.at + far, this.at - far])
        if (
          n >= 0 &&
          n < this.count &&
          this.volume.has(n) &&
          !this.screen.has(n) &&
          !this.asked.has(n) &&
          !this.failed.has(n)
        )
          return n;
    return null;
  }
}
