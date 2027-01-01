/** What papers report about labels, in words: the names that the server gives to its measures. */
import type { Schemas } from "@/api/client";
import { percent } from "@/lib/format";

type Modality = Schemas["Modality"];
export type Measure = { title: string; says: (share: number) => string; paper: string };

/** Between two people or a model and people, who are "they". In der, wer and cer less is better. */
export const MEASURES: Record<string, Measure> = {
  same_50: {
    title: "Found by both",
    says: (s) => `${percent(s)} of their labels have a partner that overlaps by half or more.`,
    paper: "F1 at IoU 0.5",
  },
  same_75: {
    title: "Drawn closely alike",
    says: (s) => `${percent(s)} have a partner that overlaps by three quarters or more.`,
    paper: "F1 at IoU 0.75",
  },
  exact: {
    title: "Exactly the same text",
    says: (s) => `${percent(s)} of what they marked begins and ends at the same character.`,
    paper: "F1, exact match",
  },
  voxels: {
    title: "Same volume",
    says: (s) => `They share ${percent(s)} of the volume that they marked, over all slices.`,
    paper: "Dice",
  },
  identity: {
    title: "Same object throughout",
    says: (s) => `In ${percent(s)} of the frames they follow the same object as one.`,
    paper: "IDF1",
  },
  der: {
    title: "Wrong speaker time",
    says: (s) =>
      `Time that is missed, made up or given to somebody else adds up to ${percent(s)} of the speech.`,
    paper: "DER",
  },
  wer: {
    title: "Wrong words",
    says: (s) => `Wrong, missing and extra words add up to ${percent(s)} of what was written.`,
    paper: "WER",
  },
  cer: {
    title: "Wrong characters",
    says: (s) => `Wrong, missing and extra characters add up to ${percent(s)} of what was written.`,
    paper: "CER",
  },
  same_time: {
    title: "Same at each time",
    says: (s) => `They name the same one ${percent(s)} of the time that either of them labeled.`,
    paper: "Agreement over time",
  },
  moments: {
    title: "Same moments",
    says: (s) => `${percent(s)} of their moments have a partner within 150 ms.`,
    paper: "F1 within 150 ms",
  },
  edges_10: {
    title: "Edges within 10 ms",
    says: (s) =>
      `Where both marked the same sound, ${percent(s)} of its edges are at most 10 ms apart.`,
    paper: "Boundaries within 10 ms",
  },
  edges_20: {
    title: "Edges within 20 ms",
    says: (s) =>
      `Where both marked the same sound, ${percent(s)} of its edges are at most 20 ms apart.`,
    paper: "Boundaries within 20 ms",
  },
  edges_50: {
    title: "Edges within 50 ms",
    says: (s) =>
      `Where both marked the same sound, ${percent(s)} of its edges are at most 50 ms apart.`,
    paper: "Boundaries within 50 ms",
  },
  words: {
    title: "Same words",
    says: (s) => `They wrote the same for ${percent(s)} of the words.`,
    paper: "Word accuracy",
  },
  characters: {
    title: "Same characters",
    says: (s) => `They wrote the same for ${percent(s)} of the characters.`,
    paper: "Character accuracy",
  },
  table_structure: {
    title: "Same rows, columns and cells",
    says: (s) => `${percent(s)} of the cells of their tables are at the same place in the grid.`,
    paper: "GriTS Top",
  },
  table_text: {
    title: "Same text in the cells",
    says: (s) => `${percent(s)} of what the cells of their tables say is the same, place by place.`,
    paper: "GriTS Con",
  },
  overlap: {
    title: "Overlap on average",
    says: (s) => `Their labels overlap by ${percent(s)}, where one without a partner counts as 0%.`,
    paper: "Mean overlap",
  },
};

/** Measures that mean something in some kinds of data only, though others have labels like these. */
const ONLY: Record<string, Modality[]> = {
  voxels: ["volume"],
  identity: ["video", "pointcloud"],
  edges_10: ["audio"],
  edges_20: ["audio"],
  edges_50: ["audio"],
};

/** Whether people who work with this kind of data report a measure. */
export const isFor = (measure: string, modality: Modality): boolean =>
  ONLY[measure]?.includes(modality) ?? true;
