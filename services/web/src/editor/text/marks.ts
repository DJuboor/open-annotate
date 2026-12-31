/** Which labels and search results lie in which block of a text. */
import { useMemo, useRef } from "react";
import { useEditor, useUnlinked } from "../context";
import { thingsIn } from "../same";
import type { Mark } from "./Block";
import { inOrder, type MountedText, type Part, partOf, type Span, useMarking } from "./marking";
import { lanes, type Passage, type Range } from "./passage";

export interface Marks {
  byBlock: Mark[][];
  /** Only the labels that can be changed, not those to compare with. */
  byId: ReadonlyMap<string, Mark>;
}

const same = (a: Mark[] | undefined, b: Mark[]): boolean =>
  a?.length === b.length &&
  a.every((m, i) => {
    const n = b[i]!;
    return (
      m.label === n.label &&
      m.lane === n.lane &&
      m.agreed === n.agreed &&
      m.thing === n.thing &&
      m.unlinked === n.unlinked
    );
  });

export function useMarks(passage: Passage, part: Part): Marks {
  const labels = useEditor((s) => s.labels);
  const hidden = useEditor((s) => s.hidden);
  const comparing = useEditor((s) => s.comparing);
  const others = useEditor((s) => s.workspace.others);
  const schema = useEditor((s) => s.workspace.label_schema);
  const unlinked = useUnlinked();
  const before = useRef<Mark[][]>([]);

  return useMemo(() => {
    const spans = (list: Iterable<unknown>): Span[] =>
      ([...list] as Span[]).filter(
        (l) =>
          l.kind === "span" && partOf(l) === part && !hidden.has(l.id) && !hidden.has(l.class_id),
      );
    const place = (l: Span) => `${l.class_id} ${l.data.start} ${l.data.end}`;
    const mine = spans(labels.values());
    const other = others.find((o) => o.assignment_id === comparing);
    const theirs = other ? spans(other.annotations) : [];
    const [ours, their] = [new Set(other && mine.map(place)), new Set(theirs.map(place))];

    const things = thingsIn(labels, schema);
    const marks = [...mine, ...theirs].map((label, i): Mark => {
      const isTheirs = i >= mine.length;
      return {
        label,
        start: passage.toUnits(label.data.start),
        end: passage.toUnits(label.data.end),
        lane: 0,
        theirs: isTheirs,
        unlinked: !isTheirs && unlinked.has(label.id),
        thing: isTheirs ? undefined : things.get(label.id)?.number,
        agreed: (isTheirs ? ours : their).has(place(label)),
      };
    });
    marks.sort((a, b) => a.start - b.start || b.end - a.end);
    const own = marks.filter((m) => !m.theirs);
    lanes(own).forEach((lane, i) => {
      own[i]!.lane = lane;
    });

    const byBlock: Mark[][] = Array.from({ length: passage.blocks.length - 1 }, () => []);
    for (const mark of marks) {
      if (mark.end <= mark.start) continue; // points behind the end of the text
      const last = passage.blockAt(mark.end - 1);
      for (let b = passage.blockAt(mark.start); b <= last; b++) byBlock[b]!.push(mark);
    }
    // Blocks where nothing changed keep their list, so they are not drawn again.
    byBlock.forEach((list, i) => {
      if (same(before.current[i], list)) byBlock[i] = before.current[i]!;
    });
    before.current = byBlock;
    return { byBlock, byId: new Map(own.map((m) => [m.label.id, m])) };
  }, [passage, part, labels, schema, unlinked, hidden, comparing, others]);
}

export type Find = Range & { current: boolean };

export function useFinds(passage: Passage, part: Part) {
  const find = useMarking((s) => s.find);
  const texts = useMarking((s) => s.texts);
  const query = find?.query ?? "";
  const ranges = useMemo(() => passage.find(query), [passage, query]);
  return useMemo(() => {
    const byBlock = new Map<number, Find[]>();
    const match = find && currentFind(texts, find).match;
    const at = match?.part === part ? match.range : undefined;
    for (const range of ranges) {
      const found = { ...range, current: range.start === at?.start };
      const last = passage.blockAt(range.end - 1);
      for (let b = passage.blockAt(range.start); b <= last; b++)
        byBlock.set(b, [...(byBlock.get(b) ?? []), found]);
    }
    return { byBlock, current: at };
  }, [passage, part, ranges, find, texts]);
}

/** The match somebody went to last, counted through all texts of the page, and how many there are. */
export function currentFind(
  texts: ReadonlyMap<Part, MountedText>,
  { query, index }: { query: string; index: number },
): { match?: { part: Part; range: Range }; count: number } {
  const all = inOrder(texts).flatMap(([part, { passage }]) =>
    passage.find(query).map((range) => ({ part, range })),
  );
  return { match: all[index], count: all.length };
}
