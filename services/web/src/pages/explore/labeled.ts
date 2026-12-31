import type { Schemas } from "@/api/client";
import { count } from "@/lib/format";
import type { Modality } from "@/ui";
import { items } from "../projects/workflow";

type Effect = Schemas["Effect"];

/** "5 get their first answer, 25 are corrected", and why the others stay as they are. */
export function effectInWords(effect: Effect, modality: Modality): string {
  const { first, corrected, same, left, why } = effect;
  const does = [
    first && `${count(first)} ${first === 1 ? "gets its" : "get their"} first answer`,
    corrected && `${count(corrected)} ${corrected === 1 ? "is" : "are"} corrected`,
    same && `${count(same)} ${same === 1 ? "has" : "have"} this answer already`,
  ].filter(Boolean);
  const said = does.length ? [`${does.join(", ")}.`] : [];
  const stay = `${items(left, modality)} ${left === 1 ? "stays as it is" : "stay as they are"}`;
  if (left && why) said.push(`${stay}. ${why}.`);
  else if (left)
    said.push(
      `${stay}, because somebody works on ${left === 1 ? "it" : "them"} now or ${left === 1 ? "it was" : "they were"} skipped.`,
    );
  return said.join(" ");
}

/** What the button does. Where all have labels already, it says that they are corrected. */
export const toLabelInWords = ({ first, corrected }: Effect, name: string, modality: Modality) =>
  first
    ? `Label ${items(first + corrected, modality)} as ${name}`
    : `Correct ${items(corrected, modality)} to ${name}`;

/** What happened to an area. Answers that people still confirm are filled in, not labels yet. */
export function labeledInWords(
  { first, corrected, left, job }: Pick<Effect, "first" | "corrected" | "left"> & { job?: unknown },
  answer: string,
  modality: Modality,
  { finished }: { finished: boolean },
): string {
  const labeled = `${job ? "Labeling" : "Labeled"} ${items(first, modality)} as ${answer}`;
  const what = !finished
    ? `${job ? "Filling in" : "Filled in"} ${answer} for ${items(first, modality)}`
    : !corrected
      ? labeled
      : first
        ? `${labeled}, and ${job ? "correcting" : "corrected"} ${count(corrected)}`
        : `${job ? "Correcting" : "Corrected"} ${items(corrected, modality)} to ${answer}`;
  return left ? `${what}. ${count(left)} ${left === 1 ? "stays" : "stay"} as before` : what;
}
