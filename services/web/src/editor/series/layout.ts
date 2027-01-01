/**
 * How the channels of a recording are arranged: in which order, how high, which lie over each other
 * and which are hidden. It is remembered in this browser for each project, by the names of the
 * channels, because the recordings of a project mostly have the same ones.
 */
import type { Channel } from "./copy";

export type Extent = "view" | "all" | [low: number, high: number];

/** Channels that are drawn over each other. */
export interface Lane {
  channels: number[];
  /** How high it is, compared to the others. */
  size: number;
  extent: Extent;
}

export interface Look {
  /** Lanes from top to bottom, by the names of their channels. */
  lanes: { names: string[]; size?: number; extent?: Extent }[];
  hidden: string[];
  /** The lanes of the project that it was made for. Others begin as the project wants them. */
  of?: string;
}
const NONE: Look = { lanes: [], hidden: [] };
const SIZES = [0.6, 1, 1.6, 2.5, 4];

/** Names with a letter at the end that says the direction, such as acc_x or Gyro Z (deg/s). */
const DIRECTION = /^(.*?)([xyz])(\W*|_(?:axis|dir))$/i;

/** What a joint was told to do, which lies over what it did: lerobot.py names them so. */
const COMMANDED = " commanded";

/** Which channels lie over each other at first: x, y and z of the same sensor. */
export function together(channels: readonly Channel[]): number[][] {
  const lanes: number[][] = [];
  const pairs = new Set<number[]>();
  const open = new Map<string, number[]>();
  const by = new Map(channels.map((c, i) => [c.name, i]));
  channels.forEach(({ name, unit, clock, of }, i) => {
    if (of) {
      lanes.push([i]); // the lanes of a project lie as somebody put them
      return;
    }
    const told = by.get(name + COMMANDED);
    if (told !== undefined) {
      const pair = [i, told];
      pairs.add(pair);
      lanes.push(pair);
      return;
    }
    if (name.endsWith(COMMANDED) && by.has(name.slice(0, -COMMANDED.length))) return;
    const [, before, letter, after] = DIRECTION.exec(name) ?? [];
    const key = letter && `${before}|${after}|${unit}|${clock}`.toLowerCase();
    const lane = key ? open.get(key) : undefined;
    if (lane) lane.push(i);
    else {
      lanes.push([i]);
      if (key) open.set(key, lanes.at(-1)!);
    }
  });
  // Without all three it was no direction, such as "flux" and "fluz".
  return lanes.flatMap((lane) =>
    lane.length === 2 && !pairs.has(lane) ? lane.map((i) => [i]) : [lane],
  );
}

/** The lanes of a recording. What the look does not know comes last, as it is at first. */
export function lanesOf(channels: readonly Channel[], look: Look): Lane[] {
  const by = new Map(channels.map((c, i) => [c.name, i]));
  const hidden = new Set(look.hidden);
  const known = new Set(look.lanes.flatMap((l) => l.names));
  const lanes: Lane[] = [];
  for (const { names, size, extent = "all" } of look.lanes) {
    const found = names.flatMap((n) => (by.has(n) && !hidden.has(n) ? by.get(n)! : []));
    const usual = channels[found[0] ?? -1]?.size ?? 1;
    if (found.length) lanes.push({ channels: found, size: size ?? usual, extent });
  }
  for (const lane of together(channels)) {
    const found = lane.filter(
      (i) => !known.has(channels[i]!.name) && !hidden.has(channels[i]!.name),
    );
    if (found.length)
      lanes.push({ channels: found, size: channels[found[0]!]!.size ?? 1, extent: "all" });
  }
  return lanes;
}

/** The look that says what the lanes are now. */
function written(channels: readonly Channel[], lanes: Lane[], hidden: string[]): Look {
  return {
    lanes: lanes.map(({ channels: own, size, extent }) => ({
      names: own.map((i) => channels[i]!.name),
      ...(size !== (channels[own[0]!]!.size ?? 1) && { size }),
      ...(extent !== "all" && { extent }),
    })),
    hidden,
  };
}

/** What people can do to the lane with a number. */
export type Change =
  | { do: "size"; by: 1 | -1 }
  | { do: "extent"; extent: Extent }
  | { do: "move"; by: 1 | -1 }
  | { do: "hide" }
  | { do: "join" }
  | { do: "part" };

export function changed(
  channels: readonly Channel[],
  look: Look,
  at: number,
  change: Change,
): Look {
  const lanes = lanesOf(channels, look);
  const lane = lanes[at];
  if (!lane) return look;
  let hidden = look.hidden;
  if (change.do === "size") {
    const { size } = lane;
    const next = change.by > 0 ? SIZES.find((s) => s > size) : SIZES.findLast((s) => s < size);
    lanes[at] = { ...lane, size: next ?? size };
  } else if (change.do === "extent") lanes[at] = { ...lane, extent: change.extent };
  else if (change.do === "move") {
    const to = at + change.by;
    if (!lanes[to]) return look;
    [lanes[at], lanes[to]] = [lanes[to]!, lane];
  } else if (change.do === "hide") {
    if (lanes.length === 1) return look;
    hidden = [...hidden, ...lane.channels.map((i) => channels[i]!.name)];
  } else if (change.do === "join") {
    if (!at) return look;
    const above = lanes[at - 1]!;
    lanes.splice(at - 1, 2, { ...above, channels: [...above.channels, ...lane.channels] });
  } else lanes.splice(at, 1, ...lane.channels.map((i) => ({ ...lane, channels: [i] })));
  // What is not shown keeps its place: hidden channels, and those of other recordings.
  const next = written(channels, lanes, hidden);
  const shown = new Set(next.lanes.flatMap((l) => l.names));
  for (const [i, { names, ...rest }] of look.lanes.entries()) {
    const others = names.filter((n) => !shown.has(n));
    if (others.length)
      next.lanes.splice(Math.min(i, next.lanes.length), 0, { names: others, ...rest });
  }
  return next;
}

/** Shows channels that were hidden, or hides them. */
export function withHidden(look: Look, names: string[], hide: boolean): Look {
  const others = look.hidden.filter((n) => !names.includes(n));
  return { ...look, hidden: hide ? [...others, ...names] : others };
}

const place = (projectId: string) => `oa-series-${projectId}`;
export function rememberedLook(projectId: string, of?: string): Look {
  const kept = localStorage.getItem(place(projectId));
  const look = kept ? { ...NONE, ...(JSON.parse(kept) as Look) } : NONE;
  return look.of === of ? look : { ...NONE, of };
}
/** Which lanes a look is for: a project that changes them is seen as it wants to be. */
export const lookOf = (lanes: readonly { name: string }[]): string | undefined =>
  lanes.length ? lanes.map((l) => l.name).join("|") : undefined;
export function rememberLook(projectId: string, look: Look): void {
  if (look.lanes.length || look.hidden.length)
    localStorage.setItem(place(projectId), JSON.stringify(look));
  else localStorage.removeItem(place(projectId));
}
export const UNTOUCHED = NONE;
