/** What is kept together when a project is divided into train and val, in words. */
import type { Schemas } from "@/api/client";
import { count, listed, plural } from "@/lib/format";
import type { Modality } from "@/ui";
import { items, nounOf, things } from "./workflow";

export type Shared = Schemas["Choice"];
export type Alike = Schemas["Alike"];
export type Remedy = Schemas["Remedy"];
type Part = Schemas["Part"];

/** "metadata:video" → video */
export const nameOf = (by: string): string =>
  by === "folder" ? "folder" : by.replace(/^metadata:/, "").replaceAll("_", " ");

/** 10, "metadata:video" → 10 videos. What is not one plain word has values instead. */
export function groupsOf(n: number, by: string): string {
  const name = nameOf(by);
  if (!/^[a-z]*[a-rt-z]$/i.test(name)) return plural(n, "value");
  const many = /[^aeiou]y$/i.test(name)
    ? `${name.slice(0, -1)}ies`
    : `${name}${/(x|z|ch|sh)$/i.test(name) ? "es" : "s"}`;
  return plural(n, name, many);
}

/** "each video": what stays whole. */
export const eachOf = (by: string): string =>
  /^\S+$/.test(nameOf(by)) ? `each ${nameOf(by)}` : `the same ${nameOf(by)}`;

/** A choice in the menu: "The same video (10 videos)". */
export function sharedInWords(by: string, modality: Modality, groups?: number): string {
  const same =
    by === "folder"
      ? `${capital(things(2, modality))} in the same folder`
      : `The same ${nameOf(by)}`;
  return groups === undefined ? same : `${same} (${groupsOf(groups, by)})`;
}

/** What else to know before choosing it. */
export function noteOf(shared: Shared, total: number, modality: Modality): string | undefined {
  if (shared.is_label) return "These are your labels, so train would have nothing of some of them";
  const rest = total - shared.items;
  return rest > 0
    ? `${items(rest, modality)} without one ${rest === 1 ? "counts by itself" : "count by themselves"}`
    : undefined;
}

export const keepInWords = (by: string): string => `Keep ${eachOf(by)} together`;
export const keptInWords = (by: string): string => `With ${eachOf(by)} kept together`;

const CHECKING = ["val", "test"];
const WRITTEN: Modality[] = ["text", "chat"];
const same = (modality: Modality) =>
  WRITTEN.includes(modality) ? "are almost the same" : "look almost the same";

/** "Of 200 images looked at in val, 136 look almost the same as one in train …" */
export function alikeInWords(alike: Alike, parts: Part[], modality: Modality): string {
  const checking = parts.filter((p) => CHECKING.includes(p.name) && p.items);
  const all = checking.reduce((sum, p) => sum + p.items, 0);
  const which =
    alike.checked < all
      ? `Of ${items(alike.checked, modality)} looked at in`
      : `Of the ${items(alike.checked, modality)} in`;
  const where = `${which} ${listed(checking.map((p) => p.name))}, ${count(alike.alike)}`;
  if (modality === "audio") {
    return `${where} are of somebody who also speaks in train. A score on them says little about the voices of other people.`;
  }
  const like = modality === "image" ? ", like frames of one video" : "";
  return `${where} ${same(modality)} as one in train${like}. A score on them says more about memory than about new ${things(2, modality)}.`;
}

/** What is left when that is kept together. */
export const remedyInWords = ({ by, alike, checked }: Remedy): string =>
  `${keptInWords(by)}, ${alike ? `it is ${count(alike)} of ${count(checked)}` : "none does"}.`;

/** What came out differently from what people expect when whole videos are divided. */
export function surprise(
  parts: Part[],
  largest: Schemas["Largest"] | null,
  by: string | null,
  modality: Modality,
): string | undefined {
  const total = parts.reduce((sum, p) => sum + p.items, 0);
  const empty = parts.filter((p) => !p.items).map((p) => p.name);
  if (by && largest && total && 2 * largest.items > total) {
    const rest = empty.length ? ` ${listed(empty)} would be empty.` : "";
    return `${capital(nameOf(by))} ${largest.name} has ${count(largest.items)} of the ${items(total, modality)}, and stays whole. So the parts are far from their shares.${rest}`;
  }
  if (!empty.length || !total) return undefined;
  const groups = parts.reduce((sum, p) => sum + p.groups, 0);
  return by && groups < parts.length
    ? `${listed(empty)} would be empty: there are only ${groupsOf(groups, by)} to divide.`
    : `${listed(empty)} would be empty. With this few ${things(2, modality)}, chance decides who gets any.`;
}

/** The same before a training. */
export const willFlatter = ({ alike, checked }: Alike): string =>
  `${count(alike)} of ${plural(checked, "picture")} for checking look almost the same as one to learn from, like frames of one video. The model would look better than it is.`;

/** How much the score of a model is worth, when it saw almost the same pictures before. */
export function flatteredInWords({ alike, checked }: Alike): string {
  return `${count(alike)} of ${plural(checked, "picture")} it was checked on look almost the same as one it learned from. In new ones it may find less.`;
}

export const nobodyShares = (modality: Modality): string =>
  `Nothing, each ${nounOf(modality)} by itself`;

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
