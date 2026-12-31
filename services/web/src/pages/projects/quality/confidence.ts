/** From which confidence on a model's suggestions are good enough. */

/** What is needed of a class: how many suggestions, and right ones, there are from 0, 0.01, … 1 on. */
export interface Curve {
  suggested: number[];
  hits: number[];
  /** Labels people made. */
  support: number;
}

interface Scored {
  suggested_from?: number[] | null;
  hits_from?: number[] | null;
  support: number;
}

/** Adds up the curves of classes. null when the suggestions have no confidence. */
export function curveOf(classes: Scored[]): Curve | null {
  const known = classes.filter((c) => c.suggested_from && c.hits_from);
  if (!known.length) return null;
  const sum = (key: "suggested_from" | "hits_from") =>
    known[0]![key]!.map((_, i) => known.reduce((all, c) => all + c[key]![i]!, 0));
  return {
    suggested: sum("suggested_from"),
    hits: sum("hits_from"),
    support: known.reduce((all, c) => all + c.support, 0),
  };
}

export interface Scores {
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

/** How good the suggestions from a confidence on are. */
export function scoresAt(curve: Curve, confidence: number): Scores {
  const i = Math.round(confidence * 100);
  const [suggested, hits] = [curve.suggested[i] ?? 0, curve.hits[i] ?? 0];
  return {
    precision: suggested ? hits / suggested : null,
    recall: curve.support ? hits / curve.support : null,
    f1: suggested + curve.support ? (2 * hits) / (suggested + curve.support) : null,
  };
}

/** The highest confidence with the best balance: at the same result, fewer suggestions to check. */
export function bestBalance(curve: Curve): number {
  let best = 0;
  for (let i = 1; i <= 100; i++) {
    if ((scoresAt(curve, i / 100).f1 ?? 0) >= (scoresAt(curve, best / 100).f1 ?? 0)) best = i;
  }
  return best / 100;
}

/** The lowest confidence from which on this share is right, or null when none is enough. */
export function firstWith(curve: Curve, precision: number): number | null {
  for (let i = 0; i <= 100; i++) {
    const found = scoresAt(curve, i / 100).precision;
    if (found !== null && found >= precision) return i / 100;
  }
  return null;
}

export interface Sureness {
  /** The confidences it is about, from 0 to 1. */
  from: number;
  to: number;
  count: number;
  /** The share of them that is right. */
  right: number;
}

/** How often suggestions are right that are 0 to 10% sure, 10 to 20%, and so on. */
export function bySureness(curve: Curve): Sureness[] {
  return Array.from({ length: 10 }, (_, i) => {
    const [first, next] = [i * 10, (i + 1) * 10];
    // The last step holds those that are completely sure, too.
    const within = (of: number[]) => of[first]! - (next === 100 ? 0 : of[next]!);
    const count = within(curve.suggested);
    return {
      from: first / 100,
      to: next / 100,
      count,
      right: count ? within(curve.hits) / count : 0,
    };
  }).filter((s) => s.count > 0);
}

/** By how much suggestions are more often right than they are sure. Below 0, the model is too sure. */
export function modesty(steps: Sureness[]): number {
  const all = steps.reduce((sum, s) => sum + s.count, 0);
  return steps.reduce((sum, s) => sum + (s.right - (s.from + s.to) / 2) * s.count, 0) / (all || 1);
}
