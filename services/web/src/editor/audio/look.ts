/** How the spectrogram looks, what suits which sounds, and where a frequency is in it. */
import type { Band } from "./segments";

/** Low tones get more room with "mel", as we hear, and even more with "log". */
export type Scale = "linear" | "mel" | "log";
export interface Look {
  /** Length of the pieces that are measured, in ms: short ones show when, long ones how high. */
  window: number;
  scale: Scale;
  /** Hz. */
  low: number;
  /** As high as the recording goes without a number. */
  high: number | null;
  /** Decibels between the darkest and nothing. Fewer show only what is loud. */
  range: number;
}

export const WINDOWS = [3, 5, 10, 20, 32, 50, 100, 200, 500, 1000, 2000, 5000];
/** Of the contrast, which is higher with fewer decibels. */
export const [LEAST_RANGE, MOST_RANGE] = [20, 100];

export interface Preset {
  name: string;
  look: Look;
  /** How fast it plays at first, where the sounds are too high or too low to be heard. */
  speed?: number;
  /** How much of a long recording is in sight at first, in ms, where half a minute is little. */
  opening?: number;
}
export const PRESETS = {
  all: { name: "All sounds", look: { window: 32, scale: "mel", low: 0, high: null, range: 62 } },
  speech: { name: "Speech", look: { window: 5, scale: "linear", low: 0, high: 5000, range: 50 } },
  birds: { name: "Birds", look: { window: 10, scale: "linear", low: 0, high: 12_000, range: 50 } },
  bats: {
    name: "Bats",
    look: { window: 3, scale: "linear", low: 10_000, high: 120_000, range: 45 },
    speed: 0.1,
  },
  whales: {
    name: "Whales",
    look: { window: 2000, scale: "log", low: 10, high: 1000, range: 40 },
    speed: 10,
    opening: 600_000,
  },
  machines: {
    name: "Machines",
    look: { window: 50, scale: "log", low: 20, high: null, range: 60 },
  },
} satisfies Record<string, Preset>;
export type PresetId = keyof typeof PRESETS;
export const presetsOf = Object.entries(PRESETS) as [PresetId, Preset][];

export const presetOf = (look: Look): PresetId | undefined =>
  presetsOf.find(([, { look: own }]) =>
    (Object.keys(own) as (keyof Look)[]).every((k) => own[k] === look[k]),
  )?.[0];

/** What suits a recording nobody has chosen anything for. */
export function likelyPreset(rate: number, hasBoxes: boolean): PresetId {
  if (rate > 96_000) return "bats";
  if (rate < 4000) return "whales";
  return hasBoxes ? "birds" : "all";
}

const LOWEST = 5; // Hz, of a scale that never reaches 0

/** Heights go from 0 at the bottom to 1. */
export class Axis {
  readonly low: number;
  readonly high: number;
  private readonly from: number;
  private readonly to: number;

  constructor(
    readonly scale: Scale,
    low: number,
    high: number | null,
    /** The highest frequency in the recording. */
    top: number,
  ) {
    this.high = Math.min(high ?? top, top);
    const least = scale === "log" ? Math.max(LOWEST, low) : low;
    this.low = least < this.high ? least : scale === "log" ? this.high / 100 : 0;
    this.from = this.bent(this.low);
    this.to = this.bent(this.high);
  }

  private bent(hz: number): number {
    if (this.scale === "mel") return Math.log1p(hz / 700);
    return this.scale === "log" ? Math.log(Math.max(hz, 1e-3)) : hz;
  }

  heightOf(hz: number): number {
    return (this.bent(hz) - this.from) / (this.to - this.from);
  }

  frequencyAt(height: number): number {
    const value = this.from + height * (this.to - this.from);
    if (this.scale === "mel") return 700 * Math.expm1(value);
    return this.scale === "log" ? Math.exp(value) : value;
  }

  get band(): Band {
    return { low: this.low, high: this.high };
  }

  /** Round frequencies for the side, so far apart that their names fit. */
  marks(height: number, apart = 22): number[] {
    const steps = [1, 2, 5].flatMap((n) => [10, 100, 1000, 10_000, 100_000].map((p) => n * p));
    let wanted: number[];
    if (this.scale === "linear") {
      const fits = (s: number) => (s / (this.high - this.low)) * height >= apart;
      const step = steps.sort((a, b) => a - b).find(fits) ?? this.high;
      const count = Math.floor(this.high / step) + 1;
      wanted = Array.from({ length: count }, (_, i) => i * step);
    } else wanted = steps.sort((a, b) => a - b);
    const found: number[] = [];
    let last = Number.NEGATIVE_INFINITY;
    for (const mark of wanted) {
      const y = this.heightOf(mark) * height;
      if (mark < this.low || mark > this.high || y - last < apart) continue;
      found.push(mark);
      last = y;
    }
    return found;
  }
}

/** 800 Hz, 2.5 kHz. */
export const pitch = (hz: number): string =>
  hz < 1000 ? `${Math.round(hz)} Hz` : `${Number((hz / 1000).toFixed(hz < 10_000 ? 2 : 1))} kHz`;
