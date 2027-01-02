/** Which words two texts do not share. */

/** A stretch of text as [start, end) in UTF-16 units, the way strings are cut. */
export type Range = [start: number, end: number];

// A command of a formula, such as \frac, is one word.
const WORDS = /\\[a-zA-Z]+|[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]/gu;
const SMALL = 400_000; // cells of the table that finds the longest common sequence

interface Words {
  words: string[];
  at: number[];
  changed: Uint8Array;
}

/** The words of a text and its signs, and where each of them begins. */
export function wordsIn(text: string): Words {
  const words: string[] = [];
  const at: number[] = [];
  for (const match of text.matchAll(WORDS)) {
    words.push(match[0]);
    at.push(match.index);
  }
  return { words, at, changed: new Uint8Array(words.length) };
}

/** Returns what is only in the first text, and what is only in the second. */
export function difference(first: string, second: string): [Range[], Range[]] {
  const [a, b] = [wordsIn(first), wordsIn(second)];
  compare(a, b, 0, a.words.length, 0, b.words.length);
  join(a, b);
  return [ranges(a, first), ranges(b, second)];
}

/** How much of a text lies in the ranges, from 0 to 1. */
export const share = (text: string, ranges: Range[]): number =>
  ranges.reduce((sum, [from, to]) => sum + to - from, 0) / (text.length || 1);

function compare(a: Words, b: Words, a0: number, a1: number, b0: number, b1: number): void {
  while (a0 < a1 && b0 < b1 && a.words[a0] === b.words[b0]) {
    a0++;
    b0++;
  }
  while (a0 < a1 && b0 < b1 && a.words[a1 - 1] === b.words[b1 - 1]) {
    a1--;
    b1--;
  }
  const [n, m] = [a1 - a0, b1 - b0];
  if (n && m && n * m <= SMALL) return align(a, b, a0, n, b0, m);
  const anchors = n && m ? sharedOnce(a, b, a0, a1, b0, b1) : [];
  if (!anchors.length) {
    a.changed.fill(1, a0, a1);
    b.changed.fill(1, b0, b1);
    return;
  }
  // Words that occur once in both hold long texts together; compare what lies between them.
  for (const [i, j] of [...anchors, [a1, b1] as const]) {
    compare(a, b, a0, i, b0, j);
    a0 = i + 1;
    b0 = j + 1;
  }
}

/** Marks everything outside of the longest common sequence. */
function align(a: Words, b: Words, a0: number, n: number, b0: number, m: number): void {
  const width = m + 1;
  const length = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      length[i * width + j] =
        a.words[a0 + i] === b.words[b0 + j]
          ? length[(i + 1) * width + j + 1]! + 1
          : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!);
    }
  }
  let [i, j] = [0, 0];
  while (i < n || j < m) {
    if (i < n && j < m && a.words[a0 + i] === b.words[b0 + j]) {
      i++;
      j++;
    } else if (j >= m || (i < n && length[(i + 1) * width + j]! >= length[i * width + j + 1]!)) {
      a.changed[a0 + i++] = 1;
    } else b.changed[b0 + j++] = 1;
  }
}

/**
 * Texts that say different things still share words such as "is" and "the". A shared stretch that
 * is shorter than the changes on both sides of it only makes them harder to read, so it goes.
 */
function join(a: Words, b: Words): void {
  const size = (words: string[]) => words.reduce((sum, w) => sum + w.length, 0);
  let [i, j] = [0, 0];
  const change = () => {
    const [i0, j0] = [i, j];
    while (a.changed[i]) i++;
    while (b.changed[j]) j++;
    return Math.max(size(a.words.slice(i0, i)), size(b.words.slice(j0, j)));
  };
  let before = change();
  while (i < a.words.length && j < b.words.length) {
    const [i0, j0] = [i, j];
    while (i < a.words.length && j < b.words.length && !a.changed[i] && !b.changed[j]) {
      i++;
      j++;
    }
    const [i1, j1] = [i, j];
    const shared = size(a.words.slice(i0, i1));
    const after = change();
    const drop = shared <= before && shared <= after;
    if (drop) {
      a.changed.fill(1, i0, i1);
      b.changed.fill(1, j0, j1);
    }
    before = drop ? before + shared + after : after;
  }
}

/** Pairs of words that occur once on both sides, as many as keep their order. */
function sharedOnce(a: Words, b: Words, a0: number, a1: number, b0: number, b1: number) {
  const once = ({ words }: Words, from: number, to: number) => {
    const places = new Map<string, number>();
    for (let i = from; i < to; i++) places.set(words[i]!, places.has(words[i]!) ? -1 : i);
    return places;
  };
  const other = once(b, b0, b1);
  const pairs: [number, number][] = [];
  for (const [word, i] of once(a, a0, a1)) {
    const j = other.get(word) ?? -1;
    if (i >= 0 && j >= 0) pairs.push([i, j]);
  }
  pairs.sort(([x], [y]) => x - y);
  // The longest increasing run of places on the other side.
  const tails: number[] = [];
  const before = new Int32Array(pairs.length).fill(-1);
  pairs.forEach(([, j], k) => {
    let [low, high] = [0, tails.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]!]![1] < j) low = middle + 1;
      else high = middle;
    }
    if (low > 0) before[k] = tails[low - 1]!;
    tails[low] = k;
  });
  const run: [number, number][] = [];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = before[k]!) run.unshift(pairs[k]!);
  return run;
}

function ranges({ words, at, changed }: Words, text: string): Range[] {
  const found: Range[] = [];
  words.forEach((word, i) => {
    if (!changed[i]) return;
    const last = found.at(-1);
    const end = at[i]! + word.length;
    if (last && i > 0 && changed[i - 1] && !text.slice(last[1], at[i]).includes("\n"))
      last[1] = end;
    else found.push([at[i]!, end]);
  });
  return found;
}
