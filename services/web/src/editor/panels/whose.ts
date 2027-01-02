/** What several people wrote about the same place, where it is not the same. */
import { useCallback, useMemo } from "react";
import type { Schemas } from "@/api/client";
import { firstName } from "@/lib/format";
import { isShape } from "../canvas/board";
import { boundsOf, type Form } from "../canvas/convert";
import type { Bounds } from "../canvas/geometry";
import { useClasses, useEditor, useSession } from "../context";
import { type Attribute, isTrack, type Label } from "../types";

type LabelSet = Schemas["LabelSet"];

export interface Written {
  /** The name of the attribute, where a class has several. */
  attribute: string | null;
  who: string;
  /** null when they wrote nothing. */
  value: string | null;
}

const SAME_PLACE = 0.5; // of the area that two labels cover together

/** Everything that people wrote differently about the place of a label, each with their names. */
export function writtenAbout(
  label: Label,
  attributes: readonly Attribute[] | undefined,
  others: readonly LabelSet[],
): Written[] {
  if (!attributes?.length || others.length < 2) return [];
  const theirs = others.flatMap((set, i) => {
    const same = atSamePlace(label, set.annotations as Label[]);
    return same ? [{ who: nameOf(set, i), of: same.attributes }] : [];
  });
  return attributes.flatMap((attribute) => {
    const names = new Map<string, string[]>();
    for (const { who, of } of theirs) {
      const value = inWords(attribute, of[attribute.id]);
      names.set(value, [...(names.get(value) ?? []), who]);
    }
    if (names.size < 2) return [];
    return [...names].map(([value, who]) => ({
      attribute: attributes.length > 1 ? attribute.name : null,
      who: who.join(", "),
      value: value || null,
    }));
  });
}

const nameOf = (set: LabelSet, i: number): string =>
  set.user ? firstName(set.user.name) : (set.origin ?? `Person ${i + 1}`);

function inWords({ type, options }: Attribute, value: unknown): string {
  if (type === "boolean") return value ? "Yes" : "No"; // a box that nobody ticked means no
  const chosen = [value ?? []].flat();
  const names = options?.length
    ? options.filter((o) => chosen.includes(o.id)).map((o) => o.name)
    : chosen.map(String);
  return names.join(", ").split(/\s+/).filter(Boolean).join(" ");
}

/** The label of the same class that covers most of the same place. */
function atSamePlace(label: Label, among: readonly Label[]): Label | undefined {
  const place = placeOf(label);
  if (!place) return undefined;
  let [best, most]: [Label | undefined, number] = [undefined, SAME_PLACE];
  for (const one of among) {
    if (one.class_id !== label.class_id || one.kind !== label.kind) continue;
    const other = placeOf(one);
    if (!other || other.page !== place.page) continue;
    const share = shared(place.bounds, other.bounds);
    if (share >= most) [best, most] = [one, share];
  }
  return best;
}

const places = new WeakMap<Label, { bounds: Bounds; page: number } | null>();

function placeOf(label: Label) {
  let place = places.get(label);
  if (place === undefined) {
    const { kind, data } = label;
    const page = (data as { page?: number | null }).page ?? 0;
    place =
      isShape(kind) && !isTrack(data) ? { bounds: boundsOf({ kind, data } as Form), page } : null;
    places.set(label, place);
  }
  return place;
}

function shared(a: Bounds, b: Bounds): number {
  const both =
    Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
    Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const area = ({ x0, y0, x1, y1 }: Bounds) => (x1 - x0) * (y1 - y0);
  return both / (area(a) + area(b) - both || 1);
}

/**
 * writtenAbout for the labels of this task: in pictures and documents, where a place is a shape. A
 * review that leads from one difference to the next asks about each of them, so the list does not.
 */
export function useWritten(): (label: Label) => Written[] {
  const { review } = useSession();
  const { others, item } = useEditor((s) => s.workspace);
  const classes = useClasses();
  const known = useMemo(() => {
    const arePlaces = item.modality === "image" || item.modality === "document";
    return { sets: arePlaces && !review ? others : [], of: new WeakMap<Label, Written[]>() };
  }, [others, item.modality, review]);
  return useCallback(
    (label) => {
      let written = known.of.get(label);
      if (!written) {
        written = writtenAbout(label, classes.get(label.class_id)?.attributes, known.sets);
        known.of.set(label, written);
      }
      return written;
    },
    [known, classes],
  );
}
