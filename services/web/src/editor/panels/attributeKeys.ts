/** The digits that set the attributes of a label. */
import type { Attribute } from "../types";

const DIGITS = [..."1234567890"];
const KEYS = [...DIGITS, ...DIGITS.map((d) => `shift+${d}`)];
/** Up to this many options are buttons to read at a glance. More are found by typing. */
export const FEW = 12;

/**
 * A key for everything that can be chosen, by attribute and option: "occluded" for a yes or no,
 * "pose/sitting" for an option, "make" for a field to type in. An attribute that shows only
 * sometimes keeps its keys, so that the others mean the same for every label.
 */
export function keysFor(attributes: readonly Attribute[]): ReadonlyMap<string, string> {
  const places = attributes.flatMap(({ id, type, options = [] }) =>
    (type === "select" || type === "multiselect") && options.length <= FEW
      ? options.map((o) => `${id}/${o.id}`)
      : [id],
  );
  return new Map(places.slice(0, KEYS.length).map((place, i) => [place, KEYS[i]!]));
}
