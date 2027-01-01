/** Which parts of a text to show when it is long: around what is marked, or else its beginning. */
export interface Range {
  start: number;
  end: number;
}

const WHOLE = 420; // letters that are shown without leaving any out
const AROUND = 70; // before and after what is marked
const CLOSE = 24; // what is left out between two parts is worth a mark for it
const MOST = 640; // letters in all
const WORD = 16; // how far to look for a place between two words

/** The parts in the order of the text, and how many ranges are in none of them. */
export function excerpt(text: string, ranges: Range[]): { parts: Range[]; left: number } {
  if (text.length <= WHOLE) return { parts: [{ start: 0, end: text.length }], left: 0 };
  if (!ranges.length) return { parts: [{ start: 0, end: between(text, WHOLE / 2, 1) }], left: 0 };
  const parts: Range[] = [];
  let shown = 0;
  let left = 0;
  for (const range of ranges.toSorted((a, b) => a.start - b.start)) {
    const start = Math.max(0, range.start - AROUND);
    const end = Math.min(text.length, range.end + AROUND);
    const last = parts.at(-1);
    if (last && range.end <= last.end) continue;
    if (shown >= MOST) left++;
    else if (last && start <= last.end + CLOSE) {
      shown += end - last.end;
      last.end = end;
    } else {
      shown += end - start;
      parts.push({ start, end });
    }
  }
  return {
    parts: parts.map(({ start, end }) => ({
      start: start ? between(text, start, 1) : 0,
      end: end < text.length ? between(text, end, -1) : end,
    })),
    left,
  };
}

/** The next place between two words, if there is one close by. It never cuts a letter in two. */
function between(text: string, at: number, step: 1 | -1): number {
  for (let n = 0; n < WORD; n++) if (/\s/.test(text[at + n * step] ?? " ")) return at + n * step;
  return /[\uDC00-\uDFFF]/.test(text[at] ?? "") ? at + step : at;
}

/** A text in pieces in which the same things are marked, the longest first. */
export function pieces<T extends Range>(part: Range, marks: T[]): (Range & { marks: T[] })[] {
  const inside = marks.filter((m) => m.start < part.end && m.end > part.start);
  const edges = new Set([part.start, part.end]);
  for (const edge of inside.flatMap((m) => [m.start, m.end]))
    if (edge > part.start && edge < part.end) edges.add(edge);
  const places = [...edges].sort((a, b) => a - b);
  return places.slice(1).map((end, n) => {
    const start = places[n]!;
    const here = inside.filter((m) => m.start < end && m.end > start);
    return { start, end, marks: here.toSorted((a, b) => b.end - b.start - (a.end - a.start)) };
  });
}
