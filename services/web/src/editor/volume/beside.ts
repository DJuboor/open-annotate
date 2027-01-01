/**
 * The other scans of the patient, at the place that is labeled.
 *
 * Each is cut along the slices of the labeled scan, with the same zoom, so that the same point of
 * the screen is the same place in all of them, and a label that is drawn in one is right in all.
 * They load after the labeled one, which people wait for.
 */
import { createStore } from "zustand/vanilla";
import type { Painter, Stage } from "../canvas/stage";
import type { ScanPlayer } from "../pointcloud/playing";
import type { Workspace } from "../types";
import { type Header, type Slice, Volume } from "./copy";
import { guessOf, inPatient, isAlong, type Lead, leadOf, led, type Shift } from "./lead";
import { Viewer } from "./viewer";

type Given = NonNullable<Workspace["item"]["beside"]>[number];
export type Layout = "beside" | "one" | "over";

/** So many are shown at once. */
export const MOST = 4;
/** Bytes on the graphics card for all others together: three with 300 slices of 512 x 512. */
const ROOM = 480e6;
const ROOM_ON_PHONE = 48e6;
/** Bytes of unpacked slices that each keeps besides, because it is drawn from the card. */
const UNPACKED = 8e6;

/** A scan beside the labeled one. Its values are asked for by the pixels of the labeled slices. */
export class Other extends Viewer {
  lead: Lead = [];
  shift: Shift = [0, 0, 0];
  /** It goes through the slices together with the labeled one. */
  isLinked = true;
  private found: { key: string; slice: Slice | undefined } | null = null;
  private moved = 0;
  private needed: number[] = [];
  private stop: () => void = () => {};

  constructor(
    volume: Volume,
    private readonly home: Header,
    given: Given,
    room: number,
  ) {
    super(volume, [], 0, `oa-scan ${given.name}`, room);
    this.isLinked = given.placed || !!given.shift;
    const { header } = volume;
    this.move(given.shift ?? (given.placed ? [0, 0, 0] : guessOf(home, header)));
  }

  /** Says where the same place is in this one. */
  move(shift: Shift): void {
    this.shift = shift;
    this.lead = leadOf(this.home, this.header, shift);
    this.moved += 1;
    this.set({ arrived: this.state.arrived + 1 });
  }

  /** Goes on by so many voxels of the labeled scan, unless that leads out of this one. */
  go(step: readonly [number, number, number], n: number): void {
    const by = inPatient(this.home, step);
    const next = this.shift.map((mm, i) => mm + by[i]!) as unknown as Shift;
    const middle = [this.home.width / 2, this.home.height / 2, n + 0.5] as const;
    const at = led(leadOf(this.home, this.header, next), middle);
    const size = [this.header.width, this.header.height, this.header.slices];
    if (at.every((place, i) => place > 0 && place < size[i]!)) this.move(next);
  }

  get isParallel(): boolean {
    return isAlong(this.lead, this.home);
  }

  /** Whether what belongs to the last slice that was asked for is here. */
  get hasHere(): boolean {
    return this.needed.every((k) => this.screen.has(k));
  }

  override get grid(): Header {
    return this.home;
  }

  override numbersOn(n: number): Slice | undefined {
    const key = `${n} ${this.state.arrived} ${this.moved}`;
    if (this.found?.key !== key) {
      const { width, height } = this.home;
      const slice = this.header.color ? null : this.screen.valuesAlong(this.lead, n, width, height);
      this.found = { key, slice: slice ?? undefined };
    }
    return this.found.slice;
  }

  override picture(n: number): HTMLCanvasElement | null {
    if (!this.numbersOn(n)) return null;
    const { width, height } = this.home;
    const source = document.createElement("canvas");
    [source.width, source.height] = [width, height];
    const ctx = source.getContext("2d")!;
    const [size, view] = [
      { width, height, ratio: 1 },
      { scale: 1, x: 0, y: 0 },
    ];
    this.screen.drawAlong(ctx, size, this.lead, n, view, this.state.shades, null);
    return source;
  }

  /** Loads all of it, once nothing more important is waiting. */
  load(): void {
    this.load = () => {};
    this.slices.start();
  }

  /** Gets what is needed for a slice of the labeled scan, where that is not much. */
  near(n: number): void {
    if (!this.isParallel) return;
    const [, , z] = led(this.lead, [this.home.width / 2, this.home.height / 2, n + 0.5]);
    const at = Math.max(0, Math.min(this.header.slices - 1, Math.floor(z)));
    this.slices.ahead(at);
    this.needed = [Math.floor(z - 0.5), Math.floor(z - 0.5) + 1].filter(
      (k) => k >= 0 && k < this.header.slices,
    );
    for (const k of this.needed) if (!this.screen.has(k)) void this.slices.scan(k).catch(() => {}); // all of it comes soon
  }

  override destroy(): void {
    this.stop();
    super.destroy();
  }

  /** Listens until it is closed. */
  onChange(redraw: () => void): void {
    this.stop = this.store.subscribe(redraw);
  }
}

export interface Series {
  name: string;
  /** Null while it is not open. */
  viewer: Viewer | null;
  /** Why it cannot be shown. */
  problem: string | null;
  isLinked: boolean;
}

interface State {
  /** The labeled one comes first. */
  series: readonly Series[];
  layout: Layout;
  /** Which series are shown, one for each pane. */
  panes: readonly number[];
  /** The one that is shown alone, and lies over the labeled one. */
  chosen: number;
  /** How much the upper one covers. */
  cover: number;
  columns: number;
  /** The pane with the pointer. */
  over: number;
}

const KEPT = "oa-beside";
const kept = (): { layout?: Layout; cover?: number } => {
  try {
    return JSON.parse(localStorage.getItem(KEPT) ?? "{}");
  } catch {
    return {};
  }
};

/** Values of a tracer, which are shown in colors over the anatomy. */
const isTracer = ({ header }: Viewer) => header.unit === "Bq/ml" || !!header.suv;

export class Beside {
  readonly store;
  private readonly stop = new AbortController();
  private frame: number;
  private hasAll = false;
  private unsubscribe: (() => void)[] = [];

  /**
   * @param stage Where they are drawn.
   * @param home The labeled scan.
   * @param given What the server says about the others.
   * @param onLink Keeps what somebody says about where the same place is.
   * @param paints Whether the values that can be painted are shown.
   * @param isSmall One is shown at a time, and the others are loaded when somebody wants them.
   */
  constructor(
    private readonly stage: Stage,
    readonly home: Viewer,
    private readonly player: ScanPlayer<true>,
    name: string,
    private readonly given: readonly Given[],
    private readonly onLink: (name: string, shift: Shift | null) => void,
    private readonly paints: () => boolean,
    private readonly isSmall: boolean,
  ) {
    const before = kept();
    const canShow = home.screen.hasCard;
    this.frame = Math.max(0, player.at);
    this.store = createStore<State>()(() => ({
      series: [
        { name, viewer: home, problem: null, isLinked: true },
        ...given.map((g) => ({
          name: g.name,
          viewer: null,
          problem: canShow
            ? g.url
              ? null
              : (g.error ?? "It is still being prepared. Open the task again in a minute.")
            : "This browser cannot cut scans, because it has no WebGL. Another browser can.",
          isLinked: g.placed || !!g.shift,
        })),
      ],
      layout: isSmall ? "one" : (before.layout ?? "beside"),
      panes: [0, ...given.map((_, i) => i + 1)].slice(0, MOST),
      chosen: 0,
      cover: before.cover ?? 0.6,
      columns: 1,
      over: 0,
    }));
    if (this.state.layout === "over") this.store.setState({ chosen: this.first });
    stage.onPanes = () => this.store.setState({ columns: stage.columns, over: stage.over });
    this.unsubscribe = [
      player.store.subscribe((s, last) => s.frame !== last.frame && this.follow(s.frame)),
      home.store.subscribe((s, last) => s.arrived !== last.arrived && this.more()),
    ];
    this.show();
  }

  destroy(): void {
    this.stop.abort();
    for (const stop of this.unsubscribe) stop();
    this.stage.onPanes = null;
    for (const other of this.others) other.destroy();
  }

  get state(): State {
    return this.store.getState();
  }

  private get others(): Other[] {
    return this.state.series.flatMap(({ viewer }) => (viewer instanceof Other ? [viewer] : []));
  }

  /** The first one that can be laid over the labeled one: a PET, if there is one. */
  private get first(): number {
    const pet = this.state.series.findIndex((s, i) => i > 0 && /\bPET\b|SPECT/.test(s.name));
    return pet > 0 ? pet : 1;
  }

  /** Which series the pointer is on, or what is large. */
  get active(): number {
    const { layout, panes, over, chosen } = this.state;
    return layout === "beside" ? (panes[over] ?? 0) : chosen;
  }

  /** The scan whose values count for keys and tools. */
  get viewer(): Viewer {
    return this.state.series[this.active]?.viewer ?? this.home;
  }

  // --- What is shown -----------------------------------------------------------------------------

  set(part: Partial<Pick<State, "layout" | "chosen" | "cover">>): void {
    this.store.setState(part);
    const { layout, cover, chosen, panes } = this.state;
    if (layout === "over" && !chosen) this.store.setState({ chosen: this.first });
    // Who chooses one that has no pane wants to see it, and there is room for only so many.
    if (!panes.includes(this.state.chosen)) this.swap(MOST - 1, this.state.chosen);
    if (!this.isSmall) localStorage.setItem(KEPT, JSON.stringify({ layout, cover }));
    this.show();
  }

  /** Shows another series in a pane. */
  swap(pane: number, next: number): void {
    const { panes, series } = this.state;
    const gone = panes[pane]!;
    const where = panes.indexOf(next);
    this.store.setState({
      panes: panes.map((s, i) => (i === pane ? next : i === where ? gone : s)),
    });
    const { viewer } = series[gone]!;
    if (where < 0 && viewer instanceof Other) {
      viewer.destroy();
      this.change(gone, { viewer: null });
    }
    this.show();
  }

  /** The one under the pointer alone, and back to all. */
  enlarge(): void {
    const { layout } = this.state;
    if (layout === "beside") this.set({ layout: "one", chosen: this.active });
    else this.set({ layout: "beside" });
  }

  nextLayout(): void {
    const all: Layout[] = ["beside", "over", "one"];
    const next = all[(all.indexOf(this.state.layout) + 1) % all.length]!;
    this.set(next === "one" ? { layout: next, chosen: 0 } : { layout: next });
  }

  /** Another series at the same slice, for a finger. */
  next(by: 1 | -1): void {
    const { series, chosen } = this.state;
    const at = chosen + by;
    if (at >= 0 && at < series.length) this.set({ chosen: at });
  }

  private change(i: number, part: Partial<Series>): void {
    this.store.setState(({ series }) => ({
      series: series.map((s, n) => (n === i ? { ...s, ...part } : s)),
    }));
  }

  private show(): void {
    const { layout, panes, chosen, series } = this.state;
    const wanted = this.isSmall || layout === "one" ? [chosen] : panes;
    for (const i of wanted) void this.open(i);
    const one = (i: number): Painter => this.painterOf(series[i]!.viewer);
    if (layout === "beside") this.stage.setPanes(panes.map(one));
    else if (layout === "one") this.stage.setPanes([one(chosen)]);
    else {
      const upper = series[chosen]!.viewer;
      // The anatomy is below, also where the PET is what is labeled.
      const turned = !!upper && isTracer(this.home) && !isTracer(upper);
      const [below, above] = turned ? [upper, this.home] : [this.home, upper];
      const paints = [this.painterOf(below), this.painterOf(above, true)];
      this.stage.setPanes([
        (...all) => {
          for (const paint of paints) paint(...all);
        },
      ]);
    }
  }

  private painterOf(viewer: Viewer | null, isUpper = false): Painter {
    if (!viewer) return () => {};
    const plane = viewer.plane("slices");
    return (ctx, view, size) => {
      const { shades, at, range } = viewer.state;
      const n = Math.max(0, this.player.state.frame);
      const shown = this.paints() ? range : null;
      const heat = isUpper ? this.state.cover : 0;
      const same: Lead = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
      if (viewer instanceof Other || isUpper) {
        const lead = viewer instanceof Other ? viewer.lead : same;
        viewer.screen.drawAlong(ctx, size, lead, n, view, shades, shown, heat);
      } else viewer.screen.draw(ctx, size, plane, [...at, n + 0.5], view, shades, shown);
    };
  }

  // --- Loading -----------------------------------------------------------------------------------

  private async open(i: number): Promise<void> {
    const { series } = this.state;
    const given = this.given[i - 1];
    if (!given?.url || series[i]!.viewer || series[i]!.problem) return;
    if (this.opening.has(i)) return;
    this.opening.add(i);
    try {
      const volume = await Volume.open(given.url, this.stop.signal, UNPACKED);
      if (this.stop.signal.aborted) return;
      const room = this.isSmall ? ROOM_ON_PHONE : ROOM / (MOST - 1);
      const other = new Other(volume, this.home.header, given, room);
      if (!other.screen.hasPlanes) {
        other.destroy();
        this.change(i, { problem: "It is too large for the memory of this graphics card." });
        return;
      }
      other.onChange(() => this.stage.redraw("picture", "overlay"));
      this.change(i, { viewer: other, isLinked: other.isLinked });
      other.near(Math.max(0, this.player.at));
      if (this.hasAll || this.isSmall) other.load();
      this.show();
    } catch {
      if (!this.stop.signal.aborted)
        this.change(i, { problem: "It could not be loaded. Check your connection." });
    } finally {
      this.opening.delete(i);
    }
  }
  private readonly opening = new Set<number>();

  retry(i: number): void {
    this.change(i, { problem: null });
    void this.open(i);
  }

  /** Once the labeled scan is here, the others follow. */
  private more(): void {
    const { loaded, header } = this.home.volume;
    if (this.hasAll || loaded < header.slices) return;
    this.hasAll = true;
    for (const other of this.others) other.load();
  }

  // --- The same place ----------------------------------------------------------------------------

  private follow(n: number): void {
    const by = n - this.frame;
    this.frame = n;
    for (const other of this.others) {
      // What is not linked yet stays where it is, while somebody looks for the same place.
      if (!other.isLinked && by) other.go([0, 0, -by], n);
      other.near(n);
    }
  }

  private get loose(): Other | null {
    const { viewer } = this;
    return viewer instanceof Other && !viewer.isLinked ? viewer : null;
  }

  /** The wheel over one that is not linked goes through that one only. */
  turn(by: number): boolean {
    const { loose } = this;
    loose?.go([0, 0, by], this.frame);
    loose?.near(this.frame);
    return !!loose;
  }

  /** And moving the picture moves only that one. */
  slide(dx: number, dy: number): boolean {
    const { scale, tall = 1 } = this.stage.view;
    this.loose?.go([-dx / scale, -dy / (scale * tall), 0], this.frame);
    return !!this.loose;
  }

  /** What is on the screen is the same place. When it was already said, it can be said again. */
  link(): void {
    const { series } = this.state;
    const loose = series.flatMap(({ viewer }, i) =>
      viewer instanceof Other && !viewer.isLinked ? [{ viewer, i }] : [],
    );
    for (const { viewer, i } of loose) {
      viewer.isLinked = true;
      this.change(i, { isLinked: true });
      this.onLink(series[i]!.name, viewer.shift);
    }
    const { viewer, active } = this;
    if (loose.length || !(viewer instanceof Other)) return;
    viewer.isLinked = false;
    this.change(active, { isLinked: false });
  }
}
