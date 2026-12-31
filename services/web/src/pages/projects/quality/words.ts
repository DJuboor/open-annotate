/** What the numbers of quality mean, in words. */
import type { Schemas } from "@/api/client";
import { count } from "@/lib/format";

type Schema = Schemas["LabelSchema"];
type Kind = Schemas["Kind"];
export type Difference = Schemas["DifferenceOut"];

/** From how many tasks on a number says something about a person. */
export const ENOUGH = 10;

const ALIKE: [Kind[], string][] = [
  [["bbox", "polygon", "mask"], "how much of the area they cover is the same"],
  [["span"], "how much of the marked text is the same"],
  [["segment"], "how much of the marked time is the same"],
  [["cuboid"], "how much of the space inside the boxes is the same"],
  [["keypoints"], "how close the points are to each other"],
  [["polyline"], "how close the lines are to each other"],
];

/** How agreement is counted for the kinds of labels that a project has. */
export function howCounted(schema: Schema): string {
  const classes = schema.classes ?? [];
  const kinds = new Set(classes.flatMap((c) => c.kinds));
  const said: string[] = [];
  if (classes.length) {
    const measures = ALIKE.filter(([of]) => of.some((k) => kinds.has(k))).map(([, how]) => how);
    said.push(
      `Two labels of the same class are compared by ${measures.join(", or ") || "how alike they are"}. A label that only one person made counts as 0%.`,
    );
    if (classes.some((c) => c.attributes?.length))
      said.push("Where labels have attributes, half of the result depends on those.");
  }
  if (schema.questions?.length)
    said.push(
      "Two answers count as 100% when they are the same. On a scale, answers close to each other count for a part, and an answer that only one person gave counts as 0%.",
    );
  if (schema.questions?.some((q) => q.type === "text"))
    said.push("What people wrote in their own words is not compared.");
  if (classes.length && schema.questions?.length)
    said.push("Labels and answers count half each in the result of a task.");
  return said.join(" ");
}

/** How the objects of one class compare, after their numbers: ", 3 the same, 81% alike". */
export function inObjects(d: Difference): string {
  if (!d.a_count || !d.b_count) return "";
  if (!d.matched) return ", none of them the same";
  const alike = Math.round((d.overlap ?? 1) * 100);
  const how =
    (alike < 99 ? `, ${alike}% alike` : "") +
    (d.turned ? `, ${d.turned === 1 ? "one faces" : `${d.turned} face`} the other way` : "");
  const values = d.value_count
    ? `, but ${count(d.value_count)} ${d.value_count === 1 ? "value differs" : "values differ"}`
    : "";
  if (d.a_count === d.matched && d.b_count === d.matched) return `, the same ones${how}${values}`;
  return `, ${d.matched} the same${how}${values}`;
}

/** Whether both made one label in the same place, so that only what they wrote is different. */
export const isOnlyValue = (d: Difference): boolean =>
  d.a_count === 1 && d.b_count === 1 && d.matched === 1 && !d.turned && d.values.length > 0;

/** The middle value, null without values. */
export function median(values: (number | null | undefined)[]): number | null {
  const known = values.filter((v) => v != null).sort((a, b) => a - b);
  const half = known.length >> 1;
  if (!known.length) return null;
  return known.length % 2 ? known[half]! : (known[half - 1]! + known[half]!) / 2;
}

type Person = Schemas["PersonStats"];

/** The ways to see whether somebody's work is right, the one that says most first. */
export const MEASURES = {
  gold: {
    name: "Gold tasks",
    says: "right on gold tasks",
    usually: "is the usual result on gold tasks.",
    value: (p: Person) => p.gold_score,
    of: (p: Person) => p.gold_count,
  },
  accepted: {
    name: "Accepted at once",
    says: "of tasks accepted as submitted",
    usually: "of somebody's tasks are usually accepted as submitted.",
    value: (p: Person) => p.accepted_first_time,
    of: (p: Person) => p.decided_count,
  },
  agreement: {
    name: "Agreement",
    says: "agreement with others",
    usually: "is how much people usually agree with the others.",
    value: (p: Person) => p.agreement,
    of: (p: Person) => p.agreement_count,
  },
} as const;
export type Measure = keyof typeof MEASURES;

/** Everybody with enough tasks to say something by a measure. */
export const measured = (people: Person[], by: Measure): Person[] =>
  people.filter((p) => MEASURES[by].value(p) !== null && MEASURES[by].of(p) >= ENOUGH);

/** The measures that say something about somebody, and the one that covers most of the team. */
export function measuresFor(people: Person[]): { usable: Measure[]; best: Measure | null } {
  const all = Object.keys(MEASURES) as Measure[];
  const usable = all.filter((by) => measured(people, by).length > 0);
  const most = Math.max(...usable.map((by) => measured(people, by).length), 0);
  return { usable, best: usable.find((by) => measured(people, by).length >= most / 2) ?? null };
}

/** The value below which a share of the values lies. */
export function quantile(values: number[], share: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (sorted.length - 1) * share;
  const [low, high] = [sorted[Math.floor(at)] ?? 0, sorted[Math.ceil(at)] ?? 0];
  return low + (high - low) * (at - Math.floor(at));
}

/** Where the true share lies with 95% certainty, after so many tasks (Wilson). */
export function sureRange(share: number, n: number): [number, number] {
  const z = 1.96;
  const middle = (share + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half =
    (z * Math.sqrt((share * (1 - share)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return [Math.max(0, middle - half), Math.min(1, middle + half)];
}

/** Those much faster than the others and less often right, with the usual time of the others. */
export function fastAndWrong(people: Person[]): { person: Person; others: number }[] {
  const known = people.filter((p) => p.gold_score != null && p.gold_count >= ENOUGH);
  const good = median(known.map((p) => p.gold_score));
  if (good == null || known.length < 3) return [];
  return known.flatMap((person) => {
    const others = median(people.filter((p) => p !== person).map((p) => p.median_task_ms));
    const time = person.median_task_ms;
    const isFast = others != null && time != null && time < others * 0.8;
    return isFast && person.gold_score! < good - 0.05 ? [{ person, others }] : [];
  });
}

type Pair = Schemas["PairAgreement"];

/**
 * Two people who say the same far more often than any two others do: they differ on less than a
 * third of what is usual. One may copy from the other, or it is one person twice. With fewer
 * than three pairs nobody knows what is usual.
 */
export function tooAlike(pairs: Pair[]): { pair: Pair; usual: number }[] {
  const known = pairs.filter((p) => p.item_count >= ENOUGH);
  const usual = median(known.map((p) => p.agreement));
  if (usual == null || known.length < 3) return [];
  return known
    .filter((p) => p.agreement > usual + 0.25 && 1 - p.agreement < (1 - usual) / 3)
    .sort((a, b) => b.item_count - a.item_count)
    .map((pair) => ({ pair, usual }));
}

const SPARK = 40;

/** The days as they are, or added up in equal parts when there are too many for a small chart. */
export function inParts(days: number[]): number[] {
  const size = Math.ceil(days.length / SPARK);
  return Array.from({ length: Math.ceil(days.length / size) }, (_, i) =>
    days.slice(i * size, (i + 1) * size).reduce((a, b) => a + b, 0),
  );
}

/** Time on an axis: in hours, or in minutes when no day has a whole hour. */
export function timeOf(days: number[]): {
  unit: "Hours" | "Minutes";
  values: number[];
  format: (value: number) => string;
} {
  const isShort = Math.max(...days, 0) < 3_600_000;
  return {
    unit: isShort ? "Minutes" : "Hours",
    values: days.map((ms) => ms / (isShort ? 60_000 : 3_600_000)),
    // Decimals only where they say something.
    format: (v) => String(Number(v.toFixed(v < 10 ? 1 : 0))),
  };
}

/** Working time to the minute, also when it is long: people are paid by it. */
export function workTime(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const rest = String(minutes % 60).padStart(2, "0");
  return `${count(Math.floor(minutes / 60))} h ${rest} min`;
}
