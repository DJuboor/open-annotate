/** What somebody sees of a scan: the place they are at, the gray values, and how planes are shown. */
import { createStore, type StoreApi } from "zustand/vanilla";
import { formOf } from "../canvas/draw";
import { round, type Shape } from "../canvas/geometry";
import { isTrack, type Keyframe, type Label, type Payloads } from "../types";
import { filledIn } from "./between";
import { type Header, paint, type Slice, type Volume, type Window } from "./copy";
import { stackOf } from "./cut";
import { type Place, type PlaneName, planeOf } from "./planes";
import { Screen, type Shades } from "./screen";
import { Slices } from "./slices";
import type { Slices as Stack } from "./stack";

export interface ViewerState {
  shades: Shades;
  /** The name of a window that the file or the kind of scan brings, or null for another one. */
  window: string | null;
  /** Column and row of the point where the planes cross. The slice is the frame of the player. */
  at: readonly [number, number];
  /** Which plane is large. Drawing works in the slices. */
  large: PlaneName;
  /** The other planes are shown beside the slices. */
  hasPlanes: boolean;
  /** Only values in this range can be painted. */
  range: readonly [number, number] | null;
  /** Goes up with every slice that arrives. */
  arrived: number;
}

/** What somebody chose last. It stays for the next scan of this kind. */
type Kept = { unit: string | null; window: string | null; shades: Shades; hasPlanes: boolean };
const keptIn = (place: string): Partial<Kept> => {
  try {
    return JSON.parse(localStorage.getItem(place) ?? "{}");
  } catch {
    return {};
  }
};

export class Viewer {
  readonly store: StoreApi<ViewerState>;
  readonly screen: Screen;
  readonly slices: Slices;
  readonly presets: Window[];
  /** Told when somebody clicks in another plane than the slices. See wholeTool.ts. */
  onPoint: ((place: Place, isOutside: boolean) => void) | null = null;

  /**
   * @param labels What is marked already. It is what somebody wants to see first.
   * @param frame The slice that a link leads to, or 0.
   * @param kept Where the browser keeps what somebody chose.
   * @param room Bytes on the graphics card, for a scan beside another one.
   */
  constructor(
    readonly volume: Volume,
    labels: Iterable<Label>,
    frame: number,
    private readonly kept = "oa-scan",
    room?: number,
  ) {
    const { header } = volume;
    const marked = frame ? null : middleOfAll(labels, header);
    const start = frame || marked?.[2] || header.start;
    this.presets = header.color ? [] : header.windows;
    this.screen = new Screen(header, (n) => volume.now(n), room);
    this.slices = new Slices(volume, this.screen, start);
    this.slices.onSlice = () => this.set({ arrived: this.state.arrived + 1 });
    const [first] = this.presets;
    const usual = first ?? { center: 127.5, width: 255 };
    const before = keptIn(kept);
    const named = this.presets.find((w) => w.name === before.window);
    // Numbers of a CT mean the same in every scan. Those of an MR do not.
    const again =
      named ?? (before.unit === "HU" && header.unit === "HU" ? before.shades : undefined) ?? usual;
    this.store = createStore<ViewerState>()(() => ({
      shades: {
        center: again.center,
        width: again.width,
        inverted: before.unit === header.unit && before.shades ? before.shades.inverted : false,
      },
      window: named?.name ?? (again === usual ? (first?.name ?? null) : null),
      at: marked ? [marked[0], marked[1]] : [header.width / 2, header.height / 2],
      large: "slices",
      hasPlanes: before.hasPlanes ?? true,
      range: null,
      arrived: 0,
    }));
  }

  /** Where down goes: to later slices, or to earlier ones where the last slice is at the head. */
  get down(): 1 | -1 {
    return this.header.letters?.last[0] === "S" ? -1 : 1;
  }

  destroy(): void {
    this.slices.destroy();
    this.screen.destroy();
  }

  get state(): ViewerState {
    return this.store.getState();
  }
  get header() {
    return this.volume.header;
  }

  set(part: Partial<ViewerState>): void {
    this.store.setState(part);
    if (!part.shades && part.hasPlanes === undefined) return;
    const { window, shades, hasPlanes } = this.state;
    const next: Kept = { unit: this.header.unit, window, shades, hasPlanes };
    localStorage.setItem(this.kept, JSON.stringify(next));
  }

  plane(name: PlaneName) {
    return planeOf(this.header, name);
  }

  /** The size of the slices that are labeled. */
  get grid(): { width: number; height: number } {
    return this.header;
  }

  /** The values at each of their pixels, as the file stores them, where they are here. */
  numbersOn(n: number): Slice | undefined {
    return this.volume.now(n);
  }

  /** The labeled slice as it looks here. */
  picture(n: number): HTMLCanvasElement | null {
    const slice = this.volume.now(n);
    if (!slice) return null;
    const { header } = this;
    const { shades } = this.state;
    const source = document.createElement("canvas");
    [source.width, source.height] = [header.width, header.height];
    const ctx = source.getContext("2d")!;
    const pixels = ctx.createImageData(header.width, header.height);
    paint(slice, { ...header, inverted: shades.inverted }, shades, pixels.data);
    ctx.putImageData(pixels, 0, 0);
    return source;
  }

  // --- Gray values -----------------------------------------------------------------------------

  /** Shows a window that the file or the kind of scan brings. */
  pick(n: number): void {
    const window = this.presets[n];
    if (!window) return;
    const { center, width } = window;
    this.set({ window: window.name, shades: { ...this.state.shades, center, width } });
  }

  invert(): void {
    const { shades } = this.state;
    this.set({ shades: { ...shades, inverted: !shades.inverted } });
  }

  /** To the right shows more values, down makes it darker. As in every viewer for scans. */
  shade(dx: number, dy: number): void {
    const { shades } = this.state;
    if (this.header.color) return;
    const { slope } = this.header;
    const least = Math.abs(slope);
    const step = Math.max(shades.width, least * 20) / 300;
    this.set({
      window: null,
      shades: {
        ...shades,
        width: Math.max(least, shades.width + dx * step),
        center: shades.center + dy * step,
      },
    });
  }

  /** Spreads the grays over the values in a part of a slice. Without it, over the whole slice. */
  spread(n: number, { x0, y0, x1, y1 }: { x0: number; y0: number; x1: number; y1: number }): void {
    const { color, slope, intercept } = this.header;
    const { width, height } = this.grid;
    const slice = this.numbersOn(n);
    if (!slice || color) {
      if (!color && this.grid === this.header)
        void this.volume.slice(n).then(() => this.spread(n, { x0, y0, x1, y1 }));
      return;
    }
    const values: number[] = [];
    const [left, right] = [Math.max(0, Math.floor(x0)), Math.min(width, Math.ceil(x1))];
    const [top, bottom] = [Math.max(0, Math.floor(y0)), Math.min(height, Math.ceil(y1))];
    const step = Math.max(1, Math.floor(Math.sqrt(((right - left) * (bottom - top)) / 40_000)));
    for (let y = top; y < bottom; y += step)
      for (let x = left; x < right; x += step) values.push(slice[y * width + x]!);
    if (!values.length) return;
    values.sort((a, b) => a - b);
    const value = (share: number) =>
      values[Math.round(share * (values.length - 1))]! * slope + intercept;
    const ends = [value(0.01), value(0.99)].sort((a, b) => a - b) as [number, number];
    this.set({
      window: null,
      shades: {
        ...this.state.shades,
        center: (ends[0] + ends[1]) / 2,
        width: Math.max(Math.abs(slope), ends[1] - ends[0]),
      },
    });
  }

  // --- Values ----------------------------------------------------------------------------------

  /** The value at a place, as people read it: "−62 HU". Null while the slice is not there. */
  valueAt([x, y, z]: Place): string | null {
    const { slope, intercept, color } = this.header;
    const { width, height } = this.grid;
    const slice = this.numbersOn(Math.floor(z));
    const [column, row] = [Math.floor(x), Math.floor(y)];
    if (!slice || color || column < 0 || row < 0 || column >= width || row >= height) return null;
    return inWords(slice[row * width + column]! * slope + intercept, this.header);
  }

  /** The values inside a mask: their mean, the highest, and how far they spread. */
  valuesIn(
    mask: Payloads["mask"],
    n: number,
  ): { mean: number; sd: number; highest: number } | null {
    const { slope, intercept, color } = this.header;
    const { width, height } = this.grid;
    const slice = this.numbersOn(n);
    if (!slice || color) return null;
    const filled = filledIn(mask, { x0: 0, y0: 0, width, height });
    let [count, sum, squares, highest] = [0, 0, 0, -Infinity];
    for (let i = 0; i < filled.length; i++) {
      if (!filled[i]) continue;
      const value = slice[i]! * slope + intercept;
      count += 1;
      sum += value;
      squares += value * value;
      highest = Math.max(highest, value);
    }
    if (!count) return null;
    const mean = sum / count;
    return { mean, sd: Math.sqrt(Math.max(0, squares / count - mean * mean)), highest };
  }

  /** Which pixels of a slice can be painted, column by column. Null when all of them can. */
  allowed(n: number): Uint8Array | null {
    const { range } = this.state;
    const { slope, intercept } = this.header;
    const { width, height } = this.grid;
    const slice = this.numbersOn(n);
    if (!range || !slice) return null;
    const out = new Uint8Array(width * height);
    const [low, high] = range.map((v) => (v - intercept) / slope).sort((a, b) => a - b);
    for (let y = 0, i = 0; y < height; y++)
      for (let x = 0; x < width; x++, i++)
        if (slice[i]! >= low! && slice[i]! <= high!) out[x * height + y] = 1;
    return out;
  }
}

/** The middle of the label that is on the most slices, where the planes cross at first. */
function middleOfAll(labels: Iterable<Label>, { slices: count }: Header): Place | null {
  let most: Stack | null = null;
  for (const { data } of labels) {
    if (!isTrack(data)) continue;
    const slices = stackOf(data, count);
    if (slices.size > (most?.size ?? 0)) most = slices;
  }
  if (!most) return null;
  const numbers = [...most.keys()].sort((a, b) => a - b);
  const n = numbers[numbers.length >> 1]!;
  const { bounds } = formOf({
    kind: kindOf(most.get(n)!.shape),
    data: most.get(n)!.shape,
  } as Shape);
  return [(bounds.x0 + bounds.x1) / 2, (bounds.y0 + bounds.y1) / 2, n];
}
const kindOf = (shape: Keyframe["shape"]): string => {
  if ("points" in shape) return Array.isArray(shape.points) ? "polyline" : "keypoints";
  return "counts" in shape ? "mask" : "rings" in shape ? "polygon" : "bbox";
};

/** A value with its unit. In a PET, first how much more that is than if it were spread evenly. */
export const inWords = (value: number, { unit, suv }: Header): string => {
  const text = `${numberOf(value)}${unit ? ` ${unit}` : ""}`;
  return suv ? `SUV ${(value * suv).toFixed(2)} by body weight, ${text}` : text;
};

/** A number as people write it, with a real minus. */
export const numberOf = (value: number): string => {
  const near = Math.abs(value) >= 100 ? Math.round(value) : round(value);
  return String(near).replace("-", "−");
};
