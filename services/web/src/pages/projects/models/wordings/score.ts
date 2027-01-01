/**
 * How good wordings are, counted in items that people finished: what was found, what is wrong, and
 * the work that is left for people. Everything is counted with boxes, also names in texts: see
 * spans.ts.
 */
export type Box = [x: number, y: number, width: number, height: number];
export interface Find {
  box: Box;
  /** null from a model that gives no score. No limit takes its finds away. */
  confidence: number | null;
  model?: string | null;
}
export interface Marked {
  class_id: string;
  box: Box;
  is_crowd: boolean;
}

/** From this overlap on a find is the thing that somebody marked. */
const FOUND = 0.5;
export interface Rules {
  /** From this overlap on it stays as it is. */
  close: number;
  /** Of one class, what overlaps more than this is one thing under two wordings, as on the server. */
  same: number;
}
export const FOR_BOXES: Rules = { close: 0.75, same: 0.6 };
/** Work by the piece: to draw a box is the unit, and the others were measured against it. */
const CORRECT = 0.5;
const REMOVE = 0.2;

/** How much two boxes overlap: what they share of both together, or of the first one alone. */
export function overlap(a: Box, b: Box, ofFirst = false): number {
  const width = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return 0;
  const both = width * height;
  return both / (a[2] * a[3] + (ofFirst ? 0 : b[2] * b[3] - both));
}

const sureOf = (find: Find): number => find.confidence ?? 1;
const surestFirst = (a: Find, b: Find): number => sureOf(b) - sureOf(a);

export const sureEnough = <T extends Find>(finds: T[], limit: number): T[] =>
  finds.filter((f) => sureOf(f) >= limit);

/** The finds of one class in a picture, each thing once: under the wording that was surest. */
export function each<T extends Find>(finds: T[], { same } = FOR_BOXES): T[] {
  const kept: T[] = [];
  for (const find of finds.toSorted(surestFirst))
    if (!kept.some((k) => overlap(k.box, find.box) > same)) kept.push(find);
  return kept;
}

/** Whether none of these finds is the same thing. */
export const isNew = (find: Find, others: Find[], { same } = FOR_BOXES): boolean =>
  !others.some((o) => overlap(o.box, find.box) > same);

export interface Count {
  /** What people marked. */
  labels: number;
  found: number;
  /** Of these, those that nobody has to correct. */
  close: number;
  wrong: number;
}
export const NOTHING: Count = { labels: 0, found: 0, close: 0, wrong: 0 };

export const sum = (counts: Count[]): Count =>
  counts.reduce(
    (a, b) => ({
      labels: a.labels + b.labels,
      found: a.found + b.found,
      close: a.close + b.close,
      wrong: a.wrong + b.wrong,
    }),
    NOTHING,
  );

/**
 * Compares the finds of one class with what people marked of it in an item. The surest find
 * chooses first, and each label is found once. In a crowd that nobody separated nothing is wrong, and
 * neither where people may not have marked everything.
 */
export function compare<T extends Find>(
  finds: T[],
  marked: Marked[],
  isUnsure: boolean,
  { close } = FOR_BOXES,
): Count & { missed: Box[]; astray: T[] } {
  const free = marked.filter((m) => !m.is_crowd).map((m) => m.box);
  const crowds = marked.filter((m) => m.is_crowd).map((m) => m.box);
  const count = { ...NOTHING, labels: free.length };
  const astray: T[] = [];
  for (const find of finds.toSorted(surestFirst)) {
    const { box } = find;
    const overlaps = free.map((f) => overlap(f, box));
    const most = Math.max(0, ...overlaps);
    if (most >= FOUND) {
      free.splice(overlaps.indexOf(most), 1);
      count.found++;
      if (most >= close) count.close++;
    } else if (!isUnsure && !crowds.some((c) => overlap(box, c, true) >= FOUND)) {
      count.wrong++;
      astray.push(find);
    }
  }
  return { ...count, missed: free, astray };
}

/** The work that is left, when drawing everything oneself is 100. Null where there is nothing to draw. */
export function work({ labels, found, close, wrong }: Count): number | null {
  if (!labels) return null;
  const left = labels - found + CORRECT * (found - close) + REMOVE * wrong;
  return (left / labels) * 100;
}

/** Numbers by chance that are the same each time, so that a range does not change by itself. */
function dice(): () => number {
  let seed = 7;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

/** Between what the work left would be in 95 of 100 other choices of as many items. */
export function range(counts: Count[]): [low: number, high: number] | null {
  const roll = dice();
  const draws: number[] = [];
  for (let n = 0; n < 1000; n++) {
    const left = work(sum(counts.map(() => counts[Math.floor(roll() * counts.length)]!)));
    if (left !== null) draws.push(left);
  }
  if (draws.length < 900) return null;
  draws.sort((a, b) => a - b);
  return [draws[Math.floor(draws.length * 0.025)]!, draws[Math.floor(draws.length * 0.975)]!];
}

export const USUAL = 0.3;
/** From how many labels on a limit can be proposed. */
const ENOUGH = 5;
const LIMITS = Array.from({ length: 17 }, (_, n) => (n + 2) / 20); // 0.1, 0.15 … 0.9

/** The limit with the least work left, given the finds of a class in some items and their labels. */
export function propose(
  items: { finds: Find[]; marked: Marked[]; isUnsure: boolean }[],
  rules = FOR_BOXES,
): number | null {
  let best: number | null = null;
  let least = Number.POSITIVE_INFINITY;
  for (const limit of LIMITS.toSorted((a, b) => Math.abs(a - USUAL) - Math.abs(b - USUAL))) {
    const count = sum(
      items.map((p) => compare(sureEnough(p.finds, limit), p.marked, p.isUnsure, rules)),
    );
    if (count.labels < ENOUGH) return null;
    const left = work(count)!;
    if (left < least) [best, least] = [limit, left];
  }
  return best;
}
