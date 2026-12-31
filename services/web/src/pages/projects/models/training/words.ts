/** What came out of a training, in words that hold without knowing machine learning. */
import type { Schemas } from "@/api/client";
import { count, duration, percent, plural } from "@/lib/format";

export type Training = Schemas["ProjectTraining"];
export type Trained = Schemas["TrainedOut"];
export type Now = Schemas["TrainingNow"];
export type Lesson = Schemas["Lesson"];

/** 0.83 → "8 of 10", and "all" or "0 of 10" only when that is so. */
export function ofTen(share: number): string {
  if (share === 1) return "all";
  if (share === 0) return "0 of 10";
  return `${Math.min(Math.max(Math.round(share * 10), 1), 9)} of 10`;
}

/** What a model is good for so far, in words that need no word from machine learning. */
export function inWords({ found, right }: { found: number; right: number | null }): string {
  if (found === 0) return "it finds nothing.";
  const finds = found === 1 ? "it finds every object" : `it finds ${ofTen(found)} objects`;
  if (right === null) return `${finds}.`;
  return right === 1
    ? `${finds}, and is right each time.`
    : `${finds}, and ${ofTen(right)} it finds are right.`;
}

/** The two numbers of an earlier model, short enough for its line. */
export function inShares({ score }: Trained): string {
  if (!score) return "not checked";
  const finds = `finds ${percent(score.found)}`;
  return score.right === null ? finds : `${finds}, ${percent(score.right)} right`;
}

/** "about 6 minutes", because it is an estimate. */
export function about(seconds: number): string {
  if (seconds < 50) return "less than a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `about ${plural(Math.max(minutes, 1), "minute")}`;
  return `about ${plural(Math.round(minutes / 60), "hour")}`;
}

const DEVICES: Record<string, string> = {
  cpu: "without a GPU",
  cuda: "on a GPU",
  mps: "on the GPU of a Mac",
};

/** From what it was made, how long that took, and on what. */
export function madeFrom(m: Trained): string {
  const device = DEVICES[(m.device ?? "").split(":")[0]!];
  const how = [`It learned for ${duration(m.seconds * 1000)}`, device].filter(Boolean).join(" ");
  return `${how}, from ${plural(m.pictures, "picture")}.`;
}

/** How many finished pictures there are that the newest model has not seen. */
export function newSince(found: Training): number {
  const [newest] = found.models;
  if (!newest || !found.lesson) return 0;
  return Math.max(found.lesson.pictures - newest.pictures - newest.skipped, 0);
}

/** Those that answered the same pictures, the oldest first: how the score grew with the labels.
 * Of those that learned from as many pictures, only the newest says something about that. */
export const growth = ({ models }: Pick<Training, "models">): Trained[] =>
  models
    .filter((m) => m.comparable && m.score)
    .filter((m, i, all) => all.findIndex((o) => o.pictures === m.pictures) === i)
    .toReversed();

/** Whether more labels are worth it, from the last two models. How much of a difference is chance
 * depends on how many objects they were checked on. */
export function outlook(models: Trained[]): string {
  const [before, last] = models.slice(-2);
  if (!before?.score || !last?.score) return "";
  const more = last.score.ap50 - before.score.ap50;
  const labels = `${count(Math.max(last.pictures - before.pictures, 0))} more pictures`;
  const { objects } = last.score;
  const chance = 1 / Math.sqrt(objects);
  if (Math.abs(more) <= Math.max(chance, 0.02)) {
    return chance > 0.02
      ? `With ${labels} it is about as good, as far as ${plural(objects, "object")} can show. More finished pictures would show smaller differences`
      : `${labels} hardly made it better`;
  }
  if (more > 0) return `${labels} made it better, so labeling more is worth it`;
  return `It got worse with ${labels}. Perhaps they were labeled differently`;
}
