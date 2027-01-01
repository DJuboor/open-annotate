/** What was measured, in words that hold without knowing what a confidence interval is. */
import type { Schemas } from "@/api/client";
import { percent } from "@/lib/format";

export type FirstPass = Schemas["FirstPass"];
export type Point = Schemas["FirstPassPoint"];

export const GOALS = [0.8, 0.9, 0.95, 0.98, 0.99];

/** 0.968 → 97. Says 100 only when it is all of them, and 0 only when it is none. */
export function ofHundred(share: number): number {
  const n = Math.round(share * 100);
  if (share < 1) return Math.max(Math.min(n, 99), share > 0 ? 1 : 0);
  return n;
}

/** The lower end of an interval, never rounded up. */
export const atLeast = (low: number): number => Math.floor(low * 100 + 1e-9);

/** 137 → 140, because it is an estimate. */
export const roundUp = (n: number): number => Math.ceil(n / 10) * 10;

/** How sure a model has to be, with more digits close to certainty, where they matter. */
export function sure(threshold: number): string {
  const digits = threshold > 0.99 && threshold < 1 ? (threshold > 0.999 ? 2 : 1) : 0;
  const scale = 10 ** (digits + 2);
  return percent(Math.floor(threshold * scale + 1e-6) / scale, digits);
}

/** How many of these items people would answer differently: what to expect, and at most. */
export function wrong(items: number, p: Point): { expected: number; most: number } {
  return {
    expected: Math.round(items * (1 - p.agreed / p.compared)),
    most: Math.ceil(items * (1 - p.low)),
  };
}

export interface Outcome {
  finishes: number;
  /** Sure enough, but kept for people, who do not know that. */
  checked: number;
  /** For people, because the model is not sure enough. */
  left: number;
  /** All items that nobody has finished. */
  open: number;
  /** The model has not answered some of these yet, so this is what to expect of them. */
  isEstimate: boolean;
}

/** What happens to the items that are not finished yet when the handle is at a point. */
export function outcome(found: FirstPass, p: Point, kept: number): Outcome {
  const sure = found.unanswered * p.share;
  const checked = Math.round((sure * kept) / 100);
  const finishes = Math.round(sure) - checked;
  const open = found.open + found.unanswered;
  return {
    finishes: p.finishes + finishes,
    checked: p.open - p.finishes + checked,
    left: Math.max(open - p.open - finishes - checked, 0),
    open,
    isEstimate: found.unanswered > 0,
  };
}

/** Whether a threshold is certain to reach the goal. */
export const reaches = (found: FirstPass, p: Point, goal: number): boolean =>
  p.compared >= found.needed && p.low >= goal;

type Example = FirstPass["examples"][number];

/** Compared items that the model would finish at a threshold, those next to it first. */
export const nextTo = (examples: Example[], threshold: number, isRight: boolean): Example[] =>
  examples
    .filter((e) => e.is_right === isRight && e.sureness >= threshold)
    .sort((a, b) => a.sureness - b.sureness);

const Z2 = 1.96 ** 2;

/** The lower end of the Wilson interval, as firstpass.py computes it. */
export function wilsonLow(right: number, total: number): number {
  const share = right / total;
  const margin = Math.sqrt(Z2 * ((share * (1 - share)) / total + Z2 / 4 / total ** 2));
  return Math.max((share + Z2 / 2 / total - margin) / (1 + Z2 / total), 0);
}

/** In how many of n items people may differ until n is too few to be sure of the goal; -1 for none. */
export function mayDiffer(n: number, goal: number): number {
  let differ = -1;
  while (differ < n && wilsonLow(n - differ - 1, n) >= goal) differ++;
  return differ;
}

/** Where the handle starts: at the best threshold, or at the one that comes closest to the goal. */
export function startAt(found: FirstPass): number {
  const { points, best } = found;
  if (best) return points.findIndex((p) => p.threshold === best.threshold);
  return points.reduce((top, p, i) => (p.low > points[top]!.low ? i : top), 0);
}

/** "Jev · 2026-12-26 10:00:00 UTC" → its model and when it ran. Imports have only a name. */
export function runOf(origin: string): { name: string; at: string | null } {
  const [, name, at] = origin.match(/^(.*) · (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC$/) ?? [];
  return name && at ? { name, at: `${at.replace(" ", "T")}Z` } : { name: origin, at: null };
}

/**
 * From which sureness on suggestions are kept. All answers are, because the curve needs them. For
 * things in pictures the limits of the project count, which people choose beside the words.
 */
export const leastSure = (project: Schemas["ProjectDetail"]): number | null =>
  project.label_schema.classes?.length ? null : 0;

/** Whether there are things to mark. Then a model helps people, but never finishes an item. */
export const hasObjects = ({ label_schema: schema }: Schemas["ProjectDetail"]): boolean =>
  !!(schema.classes?.length || schema.relations?.length);

/** Whether people see what a model said, except in the items that are kept to check it. */
export const isShownToPeople = (project: Schemas["ProjectDetail"]): boolean =>
  (project.workflow.blind_percent ?? 0) < 100;

/** What a server said, as a sentence that others can follow. */
export function ended(said: string): string {
  return /[.?!…]$/.test(said.trim()) ? said.trim() : `${said.trim()}.`;
}

/** Whether what people checked shows for certain that a model misses what was asked of it. */
export function isFalling(check: FirstPass["check"]): boolean {
  return !!check?.misses;
}
