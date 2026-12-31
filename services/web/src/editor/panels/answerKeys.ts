/** The answers that one press gives, and the key for each, which is the same in every editor. */
import { type Asked, answersOf } from "@/lib/labels";
import { FEW } from "./attributeKeys";

export interface Choice {
  value: string | number | boolean;
  name: string;
  /** The key that chooses it. Those of a long list have none: they are found by typing. */
  key?: string;
  color?: string | null;
}

/** The answers to choose from, or none where people write, compare or sort something. */
export function choicesOf(field: Asked): Choice[] {
  if (field.type === "rating") return stepsOf(field);
  const options = field.options ?? [];
  return answersOf(field).map((answer, i) => ({
    ...answer,
    key: options.length > FEW || i > 9 ? undefined : String((i + 1) % 10),
    color: options[i]?.color,
  }));
}

/**
 * On a scale a digit is the step itself, and the minus is the lowest step below zero. A 10 takes
 * the key of 0, or the one next to it when there is a 0.
 */
function stepsOf(field: Asked): Choice[] {
  const steps = answersOf(field) as { value: number; name: string }[];
  const hasZero = steps.some((s) => s.value === 0);
  return steps.map(({ value, name }, i) => {
    const special = value === 10 ? (hasZero ? "-" : "0") : value < 0 && i === 0 ? "-" : undefined;
    return { value, name, key: special ?? (value >= 0 && value < 10 ? String(value) : undefined) };
  });
}

/** The answer that a key gives. */
export const valueOfKey = (field: Asked, key: string): Choice["value"] | undefined =>
  choicesOf(field).find((c) => c.key === key)?.value;
