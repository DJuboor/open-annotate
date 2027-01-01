/** Calipers: how long it is from one place to another, how often that fits in a minute, how high. */
import type { Range } from "../audio/segments";
import { reading } from "./axis";
import type { Plot } from "./plot";

export interface Caliper {
  /** None, one or both ends in milliseconds, the earlier one first. */
  ends: number[];
  /** The lane whose values they say. */
  lane: number;
}

export interface Measured extends Range {
  lane: number;
  /** "812 ms, 74 /min, 1.12 mV" */
  text: string;
}

/** What they measure. Until the second click that is up to the pointer. */
export function caliperOf({ ends, lane }: Caliper, plot: Plot): Measured | null {
  const [first] = ends;
  const other = ends[1] ?? plot.pointer;
  if (first === undefined || other === null) return null;
  const [start, end] = [Math.min(first, other), Math.max(first, other)];
  const { scale, copy, state } = plot;
  const long = end - start;
  const often =
    scale.isTime && long > 0 && long < 60_000 ? `${Math.round(60_000 / long)} /min` : "";
  const channel = state.lanes[lane]?.channels[0];
  let high = "";
  if (channel !== undefined) {
    const [a, b] = [copy!.valueAt(channel, start), copy!.valueAt(channel, end)];
    // While only the lowest and the highest of many samples are here, there is no one value.
    if (a && b && a[0] === a[1] && b[0] === b[1])
      high = [reading(Math.abs(b[0] - a[0])), copy!.channels[channel]!.unit]
        .filter(Boolean)
        .join(" ");
  }
  return { start, end, lane, text: [scale.length(long), often, high].filter(Boolean).join(", ") };
}
