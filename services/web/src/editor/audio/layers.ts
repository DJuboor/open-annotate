/**
 * Sentences, the words in them, and the sounds in those: classes whose stretches lie in each
 * other. What lies in what is not written down anywhere, because the times say it, see tiers.py.
 */
import type { ObjectClass } from "../types";
import type { Range, Segment } from "./segments";
import { soundsIn } from "./words";

/** What may hold something longer, and what lies in it. */
interface Nested {
  readonly owner: ObjectClass;
  /** How many classes it lies in. */
  readonly depth: number;
  /** The class at the top: the same for all that belongs to one person. */
  readonly root: string;
}

/** The classes of a schema, each above those that lie in it, and one person after the other. */
export class Layers {
  readonly order: readonly ObjectClass[];
  private readonly nested = new Map<string, Nested>();
  private readonly lower = new Map<string, ObjectClass[]>();
  private held: { segments: readonly Segment[]; places: Places } | null = null;

  constructor(readonly classes: readonly ObjectClass[]) {
    const known = new Set(classes.map((c) => c.id));
    const upper = (c: ObjectClass) => (c.within && known.has(c.within) ? c.within : "");
    for (const c of classes) this.lower.set(upper(c), [...(this.lower.get(upper(c)) ?? []), c]);
    const walk = (id: string, depth: number, root?: string): ObjectClass[] =>
      (this.lower.get(id) ?? []).flatMap((owner) => {
        this.nested.set(owner.id, { owner, depth, root: root ?? owner.id });
        return [owner, ...walk(owner.id, depth + 1, root ?? owner.id)];
      });
    this.order = walk("", 0);
  }

  /** Whether any class lies in another. Without that, nothing here changes anything. */
  get areUsed(): boolean {
    return this.order.some((c) => c.within);
  }
  /** Whether a class lies in another, or another in it. */
  has(id: string): boolean {
    return this.depthOf(id) > 0 || this.below(id).length > 0;
  }
  depthOf(id: string): number {
    return this.nested.get(id)?.depth ?? 0;
  }
  below(id: string): readonly ObjectClass[] {
    return id ? (this.lower.get(id) ?? []) : [];
  }
  above(id: string): ObjectClass | undefined {
    const owner = this.nested.get(id)?.owner;
    return owner?.within ? this.nested.get(owner.within)?.owner : undefined;
  }
  /** Whether two classes belong to the same sentences, of the same person. */
  areRelated(a: string, b: string): boolean {
    return !!a && this.nested.get(a)?.root === this.nested.get(b)?.root;
  }

  /** What lies in what at the moment. */
  places(segments: readonly Segment[]): Places {
    if (this.held?.segments !== segments)
      this.held = { segments, places: new Places(this, segments) };
    return this.held.places;
  }
}

/** What lies in which stretch. */
export class Places {
  private readonly uppers = new Map<string, Segment>();
  private readonly lowers = new Map<string, Segment[]>();
  /** What lies in nothing, although its class says that it should. */
  readonly outside: readonly Segment[];

  constructor(layers: Layers, segments: readonly Segment[]) {
    const outside: Segment[] = [];
    if (layers.areUsed) {
      const byClass = new Map<string, Segment[]>();
      // Of those that begin together, the longer one holds the other.
      for (const s of [...segments].sort((a, b) => a.start - b.start || b.end - a.end)) {
        const own = byClass.get(s.label.class_id);
        if (own) own.push(s);
        else byClass.set(s.label.class_id, [s]);
      }
      for (const [id, own] of byClass) {
        const upper = layers.above(id);
        if (upper) outside.push(...this.share(byClass.get(upper.id) ?? [], own));
      }
    }
    this.outside = outside.sort((a, b) => a.start - b.start);
  }

  /** Puts each in the last one above it that holds it whole, and gives back what nothing holds. */
  private share(uppers: readonly Segment[], lowers: readonly Segment[]): Segment[] {
    const outside: Segment[] = [];
    let next = 0;
    let last: Segment | undefined;
    let latest: Segment | undefined; // of those that began, the one that ends last
    for (const s of lowers) {
      while (next < uppers.length && uppers[next]!.start <= s.start) {
        last = uppers[next++];
        if (!latest || last!.end >= latest.end) latest = last;
      }
      const upper = last && last.end >= s.end ? last : latest && latest.end >= s.end && latest;
      if (!upper) {
        outside.push(s);
        continue;
      }
      this.uppers.set(s.id, upper);
      const own = this.lowers.get(upper.id);
      if (own) own.push(s);
      else this.lowers.set(upper.id, [s]);
    }
    return outside;
  }

  above(segment: Segment): Segment | undefined {
    return this.uppers.get(segment.id);
  }
  /** What lies directly in it, in the order of time. */
  below(segment: Segment, classId?: string): readonly Segment[] {
    const all = this.lowers.get(segment.id) ?? [];
    return classId ? all.filter((s) => s.label.class_id === classId) : all;
  }
  /** Everything in it, also in what lies in it. */
  allBelow(segment: Segment): Segment[] {
    return this.below(segment).flatMap((s) => [s, ...this.allBelow(s)]);
  }
}

/**
 * What changes with a stretch that is moved or gets another edge. Edges at the same time in the
 * layers of one person are one edge, as in Praat, and what lies in something moves with it.
 *
 * @param wanted When it should begin and end. An edge stops before something would get empty.
 * @param alone Only this one changes.
 */
export function together(
  layers: Layers,
  segments: readonly Segment[],
  segment: Segment,
  wanted: Range,
  alone = false,
): Map<string, Range> {
  const own = segment.label.class_id;
  const changed = new Map<string, Range>();
  const { start, end } = segment;
  if (alone || !layers.has(own)) return changed.set(segment.id, wanted);
  const [first, last] = [wanted.start - start, wanted.end - end];
  if (first && last) {
    changed.set(segment.id, wanted);
    if (first === last)
      for (const s of layers.places(segments).allBelow(segment))
        changed.set(s.id, { start: s.start + first, end: s.end + first });
    return changed;
  }
  if (!first && !last) return changed.set(segment.id, wanted);
  const [from, to] = first ? [start, wanted.start] : [end, wanted.end];
  const meets = segments.filter(
    (s) =>
      s.start < s.end &&
      (s.start === from || s.end === from) &&
      layers.areRelated(own, s.label.class_id),
  );
  const least = Math.max(...meets.map((s) => (s.end === from ? s.start + 1 : 0)));
  const most = Math.min(...meets.map((s) => (s.start === from ? s.end - 1 : to + 1)));
  const at = Math.max(least, Math.min(most, to));
  for (const s of meets)
    changed.set(s.id, s.start === from ? { start: at, end: s.end } : { start: s.start, end: at });
  return changed;
}

/** What the text of a class is divided into below it. Whole: it has one below it, with its own text. */
export type Cut = "whole" | "words" | "parts" | "sounds";
const ENOUGH = 200;

/**
 * How a class is divided, as it was done so far in this recording. Where nothing is yet, the
 * lowest layer but one holds words, and what is above it is divided into words, or is one line.
 */
export function cutOf(
  layers: Layers,
  segments: readonly Segment[],
  places: Places,
  classId: string,
): Cut {
  const lower = layers.below(classId).find((c) => !c.moments);
  if (!lower) return "whole";
  const own = segments.filter((s) => s.label.class_id === classId);
  const done = own
    .map((s) => places.below(s, lower.id).map((l) => l.text.trim()))
    .filter((texts) => texts.length)
    .slice(0, ENOUGH);
  const hasSpaces = (text: string) => /\S\s+\S/.test(text);
  if (done.length) {
    if (done.every((texts) => texts.length === 1) && done.some(([text]) => hasSpaces(text!))) return "whole"; // biome-ignore format: one thought
    if (own.some((s) => hasSpaces(s.text))) return "words";
    const texts = done.flat().filter(Boolean);
    const long = texts.filter((text) => soundsIn(text).length > 1).length;
    return long * 2 > texts.length ? "parts" : "sounds";
  }
  const under = layers.below(lower.id).find((c) => !c.moments);
  if (under && layers.below(under.id).some((c) => !c.moments)) return "whole";
  if (own.some((s) => hasSpaces(s.text))) return "words";
  return under || !(layers.depthOf(classId) || lower.fills) ? "words" : "sounds";
}

/** Whether all in a class have equal shares of what they lie in: their times were only counted. */
export function isShared(
  places: Places,
  own: readonly Segment[],
  segments: readonly Segment[],
  classId: string,
): boolean {
  const uppers = new Set<Segment>();
  for (const s of own.length ? own : segments) {
    const upper = s.label.class_id === classId && places.above(s);
    if (upper) uppers.add(upper);
    if (uppers.size === ENOUGH) break;
  }
  const several = [...uppers].map((u) => [u, places.below(u, classId)] as const).filter(([, all]) => all.length > 1); // biome-ignore format: one thought
  return (
    several.length > 0 &&
    several.every(([{ start, end }, all]) =>
      all.every((s, i) => Math.abs(s.start - start - ((end - start) * i) / all.length) <= 1),
    )
  );
}
