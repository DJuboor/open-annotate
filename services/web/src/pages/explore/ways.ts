/** The ways to compare items, in words. Each has a map on which those that are alike lie together. */
import type { Modality } from "@/ui";
import type { Way } from "./data";
import type { MapState } from "./state";

const WAYS: Record<
  Way,
  { name: string; about: (items: string) => string; similar: string; only?: string }
> = {
  voice: {
    name: "Voice",
    about: (items) => `Who speaks: ${items} of the same person lie together, whatever they say`,
    similar: "By the same voice",
    only: "Only those in which somebody speaks are on this map.",
  },
  words: {
    name: "Words",
    about: (items) =>
      items === "documents"
        ? "What is written: documents about the same thing lie together, whatever they look like"
        : `What is said: ${items} about the same thing lie together, whoever speaks`,
    similar: "With similar words",
    only: "Only those with words are on this map.",
  },
  sound: {
    name: "Sound",
    about: (items) => `What it sounds like: ${items} of speech, rain or an engine lie together`,
    similar: "With a similar sound",
  },
  look: {
    name: "Looks",
    about: (items) => `What one sees: ${items} that look alike lie together`,
    similar: "That look alike",
  },
  shape: {
    name: "Curves",
    about: (items) => `How the curves run: ${items} with similar ones lie together`,
    similar: "With similar curves",
  },
};

const ITEMS: Partial<Record<Modality, string>> = {
  audio: "recordings",
  video: "videos",
  document: "documents",
};

/** A way in the address, or null when there is none that exists. */
export const readWay = (asked: string | null): Way | null =>
  asked !== null && asked in WAYS ? (asked as Way) : null;

export const nameOfWay = (way: Way): string => WAYS[way].name;

/** What lies together. */
export const aboutWay = (way: Way, kind: Modality | undefined): string =>
  WAYS[way].about((kind && ITEMS[kind]) ?? "items");

/** What is over items that are like another one, when they can be so in several ways. */
export const similarBy = (way: Way): string => WAYS[way].similar;

/** Why some items are not on the map of a way. Left out where they only wait to be read. */
export const onlyOn = (way: Way | null): string | undefined => (way ? WAYS[way].only : undefined);

/** Whether a map has fewer items than there are, because nobody speaks in the others. */
export const isPart = ({ made, status }: Pick<MapState, "made" | "status">): boolean =>
  made.count < status.items && !!onlyOn(status.way);

/**
 * What a description is compared with on the map of a way. It cannot be compared with a voice, so
 * there it is what somebody says, or else the sound.
 */
export const comparedOn = (way: Way | null, ways: readonly Way[]): Way | null =>
  way !== "voice" ? way : ways.includes("words") ? "words" : "sound";

/** How a description has found something. */
export const foundBy = (way: Way, kind: Modality | undefined): string => {
  if (way === "sound") return "By what it sounds like";
  if (way === "look") return "By what it looks like";
  return kind === "document" ? "By what is written" : "By what is said";
};
