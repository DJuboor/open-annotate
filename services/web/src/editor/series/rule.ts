/** Where a channel stays above or below a value for some time. */
import type { Range } from "../audio/segments";
import { type Copy, REDUCED } from "./copy";

export interface Rule {
  channel: number;
  above: boolean;
  value: number;
  /** Milliseconds that it has to last. */
  atLeast: number;
}

/**
 * Goes from the overview down to the samples, and only into the parts where the lowest and highest
 * value do not decide yet, so that a recording of any length is answered from few parts of its file.
 */
export async function where(
  copy: Copy,
  { channel, above, value, atLeast }: Rule,
  onProgress: (share: number) => void,
  signal: AbortSignal,
): Promise<Range[]> {
  const { clock: n, offset } = copy.channels[channel]!;
  const clock = copy.clocks[n]!;
  const member = clock.members.indexOf(channel);
  const at = value - offset;
  const runs: [number, number][] = []; // in samples, each to before its end
  const add = (from: number, to: number) => {
    const last = runs.at(-1);
    if (last && last[1] === from) last[1] = to;
    else runs.push([from, to]);
  };
  let open: [number, number][] = [[0, clock.levels[clock.coarsest]!.count]];
  for (let level = clock.coarsest; level >= 0 && open.length; level--) {
    const size = REDUCED ** level;
    const next: [number, number][] = [];
    const { block } = clock.levels[level]!;
    for (const [i, [from, to]] of open.entries()) {
      // A part can be longer than what stays in memory, so it is gone through block by block.
      for (let first = Math.floor(from / block) * block; first < to; first += block) {
        const some = Math.min(to, first + 8 * block);
        if (!copy.there(clock, level, first, first + 1) || !copy.isWhole(clock, level, first, some))
          await copy.load(clock, level, first, some);
        if (signal.aborted) throw signal.reason;
        const [one] = copy.there(clock, level, first, first + 1)!;
        const values = one!.values[member]!;
        const end = Math.min(to, first + one!.count);
        for (let k = Math.max(from, first); k < end; k++) {
          const low = level ? values[2 * (k - first)]! : values[k - first]!;
          const high = level ? values[2 * (k - first) + 1]! : low;
          if (above ? low > at : high < at) add(k * size, Math.min(clock.count, (k + 1) * size));
          else if (level && (above ? high > at : low < at)) {
            const last = next.at(-1);
            const children = [k * REDUCED, (k + 1) * REDUCED] as [number, number];
            if (last && last[1] === children[0]) last[1] = children[1];
            else next.push(children);
          }
        }
      }
      onProgress((clock.coarsest - level + (i + 1) / open.length) / (clock.coarsest + 1));
    }
    const { count } = clock.levels[Math.max(0, level - 1)]!;
    open = next.map(([a, b]) => [a, Math.min(b, count)]);
  }
  runs.sort((a, b) => a[0] - b[0]);
  const whole: [number, number][] = [];
  for (const run of runs) {
    const last = whole.at(-1);
    if (last && last[1] === run[0]) last[1] = run[1];
    else whole.push([...run]);
  }
  const timeOf = async (index: number) => {
    if (index >= clock.count) return copy.length;
    if (copy.timeAt(clock, index) === null) await copy.load(clock, 0, index, index + 1);
    return copy.timeAt(clock, index)!;
  };
  const found: Range[] = [];
  for (const [from, to] of whole) {
    const range = { start: await timeOf(from), end: await timeOf(to) };
    if (range.end - range.start >= atLeast) found.push(range);
  }
  return found;
}
