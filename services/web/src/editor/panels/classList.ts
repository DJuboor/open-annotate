/** What people choose a class from: the tree of classes, which groups are open, and the keys. */
import { useMemo } from "react";
import { useEditor } from "../context";
import type { Labels, ObjectClass } from "../types";
import { type Kept, useKeeping, useKept } from "./kept";
import { LIKELY, TOO_MANY, useLikely, withUsed } from "./likely";
import { useRemarks } from "./remarks";

/** With more classes than digits, groups fold, so that the digits reach every class of one. */
export const DIGITS = 10;

export interface ClassRow {
  item: ObjectClass;
  depth: number;
  /** The digit that chooses it, for the first ten that show. */
  digit?: string;
  /** Labels of this class, or of all classes below this heading. */
  count: number;
  /** Set for a heading, which nothing is marked with. */
  group?: { open: boolean; keys?: string };
  /** The first of a numbered group that is not used here yet. */
  isNext?: boolean;
  /** Used here or likely, and so before all others. */
  isLikely?: boolean;
}

interface Placed {
  item: ObjectClass;
  depth: number;
  /** The headings it stands below, the nearest first. */
  headings: ObjectClass[];
}

/** Classes with children after their parent, and what each one belongs to. */
export function inTree(classes: readonly ObjectClass[]): Placed[] {
  const known = new Set(classes.map((c) => c.id));
  const children = new Map<string | null, ObjectClass[]>();
  for (const c of classes) {
    const parent = c.parent && known.has(c.parent) ? c.parent : null;
    children.set(parent, [...(children.get(parent) ?? []), c]);
  }
  const below = (parent: string | null, depth: number, headings: ObjectClass[]): Placed[] =>
    (children.get(parent) ?? []).flatMap((item) => [
      { item, depth, headings },
      ...below(item.id, depth + 1, item.kinds.length ? headings : [item, ...headings]),
    ]);
  return below(null, 0, []);
}

const doFold = (tree: readonly Placed[]): boolean => {
  const marks = tree.filter((t) => t.item.kinds.length).length;
  return marks > DIGITS && marks < tree.length;
};

const digitOf = ({ item }: Placed, i: number): [string, string] => [item.id, String((i + 1) % 10)];
/** Whether some classes are for whole parts of a recording, and others for what happens between. */
const hasStages = (tree: readonly Placed[]): boolean =>
  tree.some((t) => t.item.part_ms) &&
  tree.some((t) => t.item.kinds.includes("segment") && !t.item.part_ms);

/**
 * With numbered classes among more than there are digits, such as 20 speakers and two sounds, a
 * digit always means the same: 1 to 8 are the speakers and 9 and 0 the sounds.
 */
function lastingDigits(markable: readonly Placed[]): Map<string, string> | null {
  // Stages and events are typed blind, all night, so the first ones of the schema keep theirs.
  if (hasStages(markable)) return new Map(markable.slice(0, DIGITS).map(digitOf));
  const isNumbered = (t: Placed) => !!t.headings[0]?.interchangeable;
  const numbered = markable.filter(isNumbered);
  const others = markable.filter((t) => !isNumbered(t));
  const groups = new Set(numbered.map((t) => t.headings[0]!.id));
  if (markable.length <= DIGITS || groups.size !== 1 || others.length > DIGITS / 2) return null;
  const all = [...numbered.slice(0, DIGITS - others.length), ...others];
  return new Map(all.map(digitOf));
}

/** The digit that chooses each class once its group is open, before anything is labeled. */
export function digitsOf(tree: readonly Placed[]): Map<string, string> {
  const lasting = lastingDigits(tree.filter((t) => t.item.kinds.length));
  if (lasting) return lasting;
  const folds = doFold(tree);
  const before = new Map<string, number>(); // by group; "" stands for those that always show
  const found = new Map<string, string>();
  for (const { item, headings } of tree) {
    if (!item.kinds.length) continue;
    const groups = ["", ...headings.map((h) => h.id)];
    const digit = groups.reduce((sum, id) => sum + (before.get(id) ?? 0), 1);
    if (digit <= DIGITS) found.set(item.id, String(digit % 10));
    const own = folds ? (headings[0]?.id ?? "") : "";
    before.set(own, (before.get(own) ?? 0) + 1);
  }
  return found;
}

/** Whether digits go to what people use, because there are more classes and no groups to open. */
const followsUse = (tree: readonly Placed[]): boolean =>
  tree.length > DIGITS && !hasStages(tree) && tree.every((t) => t.item.kinds.length);

/** All classes in one list: those with digits, those used here, those that are likely, the rest. */
function inOneList(
  tree: readonly Placed[],
  counts: ReadonlyMap<string, number>,
  likely: readonly string[],
  kept: Kept,
): ClassRow[] {
  const placed = new Map(tree.map((t) => [t.item.id, t]));
  const isKept = new Set(kept.flatMap(([id, place]) => (place === null ? [] : [id])));
  const perhaps = tree.length > TOO_MANY ? likely.slice(0, LIKELY) : [];
  // Before anything is used the digits go to the likely ones, or else to the first of the schema.
  const usual = perhaps.length ? perhaps : [...placed.keys()];
  const spare = usual.slice(DIGITS).filter((id) => !isKept.has(id));
  const atDigits = Array.from({ length: DIGITS }, (_, i) => {
    const own = kept.find(([id, place]) => place === i && placed.has(id))?.[0];
    return own ?? (isKept.has(usual[i] ?? "") ? spare.shift() : usual[i]);
  });
  const first = new Set(
    [...atDigits, ...counts.keys(), ...perhaps].filter((id) => id !== undefined),
  );
  // Below something else than their parent, classes that belong to others do not move in.
  const isMoved = [...first].some((id, i) => tree[i]?.item.id !== id);
  const row = ({ item, depth: own }: Placed): ClassRow => {
    const depth = isMoved ? 0 : own;
    const at = atDigits.indexOf(item.id);
    const digit = at < 0 ? undefined : String((at + 1) % 10);
    const isLikely = perhaps.length > 0 && first.has(item.id);
    return { item, depth, digit, count: counts.get(item.id) ?? 0, isLikely };
  };
  return [
    ...[...first].flatMap((id) => placed.get(id) ?? []).map(row),
    ...tree.filter((t) => !first.has(t.item.id)).map(row),
  ];
}

/**
 * The classes to show.
 *
 * @param counts How many labels each class has.
 * @param active The class new labels get. Its group is open unless somebody opened another.
 * @param opened The heading somebody opened, or "" after folding the last open one.
 * @param absent Classes that somebody looked for in vain. Among many, they need no digit.
 * @param likely Classes that the item probably has. Among very many, only these have digits.
 * @param kept The classes that somebody used in this project with their digits, see kept.ts.
 */
export function rowsOf(
  tree: readonly Placed[],
  counts: ReadonlyMap<string, number>,
  active: string | null,
  opened: string | null,
  absent: ReadonlySet<string> = new Set(),
  likely: readonly string[] = [],
  kept: Kept = [],
): ClassRow[] {
  if (followsUse(tree)) return inOneList(tree, counts, likely, kept);
  const markable = tree.filter((t) => t.item.kinds.length);
  const folds = doFold(tree);
  const lasting = lastingDigits(markable);
  const from = tree.find((t) => t.item.id === (opened ?? active));
  const open = new Set([from?.item.id, ...(from?.headings.map((h) => h.id) ?? [])]);
  const isOpen = (heading: ObjectClass) => !folds || open.has(heading.id);
  const inGroup = new Map<string, number>();
  for (const { item, headings } of markable)
    for (const { id } of headings)
      inGroup.set(id, (inGroup.get(id) ?? 0) + (counts.get(item.id) ?? 0));

  const front = lasting || markable.length <= TOO_MANY ? [] : before(markable, counts, likely);
  const first = front.map((item, i): ClassRow => {
    const digit = absent.has(item.id) ? undefined : String(i + 1);
    return { item, depth: 0, count: counts.get(item.id) ?? 0, digit, isLikely: true };
  });
  const others = front.length ? tree.filter((t) => !front.includes(t.item)) : tree;

  let [digits, groups] = [front.length ? DIGITS : 0, 0];
  const offered = new Set<string>(); // numbered groups whose next one is there already
  const rest = others.flatMap(({ item, depth, headings }) => {
    const heading = !item.kinds.length;
    const keys = heading && folds && !depth && ++groups < 10 ? `shift+${groups}` : undefined;
    if (!headings.every(isOpen)) return [];
    if (heading)
      return { item, depth, count: inGroup.get(item.id) ?? 0, group: { open: isOpen(item), keys } };
    const count = counts.get(item.id) ?? 0;
    const [nearest] = headings;
    let isNext = false;
    if (nearest?.interchangeable && !count) {
      const isFirst = !offered.has(nearest.id);
      offered.add(nearest.id);
      if (item.id !== active && !isFirst) {
        if (markable.length <= DIGITS) digits++; // it keeps its digit, so those after it do too
        return [];
      }
      isNext = item.id !== active;
    }
    if (lasting) return { item, depth, count, digit: lasting.get(item.id), isNext };
    // Among few classes each keeps its digit, whatever somebody says about the others.
    const needsDigit = markable.length <= DIGITS || !absent.has(item.id);
    const digit = digits < DIGITS && needsDigit ? String(++digits % 10) : undefined;
    return { item, depth, count, digit, isNext };
  });
  return [...first, ...rest];
}

/** The classes that stand before all others, because they are used here or likely. */
function before(
  markable: readonly Placed[],
  counts: ReadonlyMap<string, number>,
  likely: readonly string[],
): ObjectClass[] {
  const classes = new Map(markable.map((t) => [t.item.id, t.item]));
  const used = [...counts].filter(([id, n]) => n > 0 && classes.has(id)).map(([id]) => id);
  return withUsed(likely, new Set(used)).flatMap((id) => classes.get(id) ?? []);
}

const countsOf = (labels: Labels): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const { class_id } of labels.values()) counts.set(class_id, (counts.get(class_id) ?? 0) + 1);
  return counts;
};

export function useClassTree(): Placed[] {
  const classes = useEditor((s) => s.workspace.label_schema.classes);
  return useMemo(() => inTree(classes ?? []), [classes]);
}

/** The classes as every list of this editor shows them, so that a digit means the same in all. */
export function useClassRows(): ClassRow[] {
  const tree = useClassTree();
  const labels = useEditor((s) => s.labels);
  const active = useEditor((s) => s.activeClass);
  const opened = useEditor((s) => s.openGroup);
  const remarks = useRemarks();
  const likely = useLikely().classes;
  const kept = useKept();
  const [counts, absent] = useMemo(() => {
    const found = new Map(countsOf(labels));
    const absent = new Set<string>();
    if (!remarks.offered.length) return [found, absent];
    // Those people looked for in vain come after the ones that are there, and before all others.
    for (const { item } of tree) {
      const said = remarks.of(item.id);
      if (said && !found.has(item.id)) found.set(item.id, 0);
      if (said === "absent") absent.add(item.id);
    }
    return [found, absent];
  }, [labels, remarks, tree]);
  return useMemo(
    () => rowsOf(tree, counts, active, opened, absent, likely, kept),
    [tree, counts, active, opened, absent, likely, kept],
  );
}

/** Lets the classes that get labels keep their digits, or take one. */
export function useKeptDigits(rows: readonly ClassRow[]): void {
  const tree = useClassTree();
  const at = (digit: number) => rows.find((r) => r.digit === String(digit % 10))?.item.id;
  useKeeping(followsUse(tree) ? Array.from({ length: DIGITS }, (_, i) => at(i + 1)) : null);
}
