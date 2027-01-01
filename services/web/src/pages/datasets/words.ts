/** How the parts of a dataset are called on screen. */
import type { Schemas } from "@/api/client";
import { count, duration, plural } from "@/lib/format";
import type { Modality } from "@/ui";

export type Dataset = Schemas["DatasetOut"];
export type Item = Schemas["ItemOut"];
export type ItemDetail = Schemas["ItemDetail"];
export type ItemFilter = Schemas["ItemFilter"];
export type Selection = Schemas["Selection"];
export type Facets = Schemas["Facets"];

const KINDS: Record<Modality, [one: string, many: string]> = {
  image: ["image", "images"],
  video: ["video", "videos"],
  audio: ["recording", "recordings"],
  text: ["text", "texts"],
  document: ["document", "documents"],
  chat: ["chat or trace", "chats and traces"],
  pointcloud: ["point cloud", "point clouds"],
  series: ["time series", "time series"],
  volume: ["medical image", "medical images"],
};

/** { image: 300, video: 2 } → 300 images, 2 videos */
export function kindsIn(kinds: Record<string, number>): string {
  return Object.entries(kinds)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([kind, n]) => plural(n, ...KINDS[kind as Modality]))
    .join(", ");
}

/** { image: 1 } → 1 image is not in this project. Null when there are none. */
export function othersOutside(kinds: Record<string, number>): string | null {
  const n = Object.values(kinds).reduce((sum, one) => sum + one, 0);
  const all = kindsIn(kinds).replace(/, ([^,]*)$/, " and $1");
  return n ? `${all} ${n === 1 ? "is" : "are"} not in this project` : null;
}

/** The kind that most items of a dataset are of. */
export const mainKind = ({ modalities }: Dataset): Modality | undefined =>
  (Object.entries(modalities) as [Modality, number][]).sort((a, b) => b[1] - a[1])[0]?.[0];

/** So many items of a dataset, called what they are when all are of one kind. */
export const nounOf = ({ modalities }: Dataset, n: number): string => {
  const kinds = Object.keys(modalities).filter((kind) => modalities[kind]);
  return kinds.length === 1 ? plural(n, ...KINDS[kinds[0] as Modality]) : itemsOf(n);
};

/** The kind of one item. */
export const kindOf = (kind: Modality): string =>
  KINDS[kind][0].charAt(0).toUpperCase() + KINDS[kind][0].slice(1);

/** The tasks that are deleted with some items, and the work on them. */
export function tasksOn({ tasks, labels, projects }: Schemas["SelectionUsage"]): string {
  const names = projects.map((p) => p.name).join(", ");
  const work = labels ? `${plural(labels, "final label")} and everything else` : "everything";
  return `${plural(tasks, "task")} in ${names || "projects"} with ${work} people did on ${tasks === 1 ? "it" : "them"}`;
}

const digits = (most: number) => (value: number) =>
  value.toLocaleString("en-US", { maximumFractionDigits: most });
const share = (value: number) => `${Math.round(value * 100)}%`;

interface Signal {
  name: string;
  format: (value: number) => string;
  /** What comes first when sorted by it, upwards and downwards. */
  order: [string, string];
}

const SIGNALS: Record<string, Signal> = {
  brightness: { name: "Brightness", format: share, order: ["Darkest", "Brightest"] },
  contrast: { name: "Contrast", format: share, order: ["Lowest contrast", "Highest contrast"] },
  sharpness: { name: "Sharpness", format: digits(0), order: ["Blurriest", "Sharpest"] },
  saturation: { name: "Color", format: share, order: ["Grayest", "Most colorful"] },
  megapixels: {
    name: "Megapixels",
    format: digits(2),
    order: ["Fewest pixels", "Most pixels"],
  },
  aspect_ratio: { name: "Width to height", format: digits(2), order: ["Tallest", "Widest"] },
  file_mb: { name: "File size in MB", format: digits(2), order: ["Smallest", "Largest"] },
  seconds: { name: "Length", format: (s) => duration(s * 1000), order: ["Shortest", "Longest"] },
  pages: { name: "Pages", format: digits(0), order: ["Fewest pages", "Most pages"] },
  characters: { name: "Characters", format: digits(0), order: ["Shortest", "Longest"] },
  messages: { name: "Messages", format: digits(0), order: ["Fewest messages", "Most messages"] },
  channels: {
    name: "Channels",
    format: digits(0),
    order: ["Fewest channels", "Most channels"],
  },
  samples: { name: "Samples", format: digits(0), order: ["Fewest samples", "Most samples"] },
  slices: { name: "Slices", format: digits(0), order: ["Fewest slices", "Most slices"] },
  points: { name: "Points", format: digits(0), order: ["Fewest points", "Most points"] },
};

/** A measured property of an item. Ones without a name here are shown with their own. */
export const signalOf = (id: string): Signal =>
  SIGNALS[id] ?? { name: id, format: digits(3), order: [`Lowest ${id}`, `Highest ${id}`] };

/** A metadata value on one line. */
export const wordsOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "boolean"
      ? value
        ? "Yes"
        : "No"
      : typeof value === "number"
        ? digits(4)(value)
        : value == null
          ? ""
          : JSON.stringify(value);

/** False for a row that came without an id. Its key is how it begins, and a code: see rows.py. */
export const isNamed = (key: string): boolean => !/(^[0-9a-f]{20}|\S )[0-9a-f]{12}$/.test(key);

/** route-3/cam-1/0001.jpg → 0001.jpg, or the first words of what has no name. */
export function nameOf(item: Pick<Item, "key" | "modality" | "preview">): string {
  const { key } = item;
  if (isNamed(key)) return key.slice(key.lastIndexOf("/") + 1) || key;
  return item.preview?.trim().split("\n", 1).join("").slice(0, 80) || kindOf(item.modality);
}

export const itemsOf = (n: number): string => (n === 1 ? "1 item" : `${count(n)} items`);

const READ = new Set<Modality | undefined>(["text", "chat", "document"]);

/** Whether people read it, instead of seeing at a glance what it is. */
export const isRead = (kind: Modality | undefined): boolean => READ.has(kind);

/** The API sends so many letters of what is said, and cuts it in the middle of a word. */
const CUT = 280;

/** What somebody says in a recording, or how that begins. */
export function quoted(speech: string): string {
  const isCut = speech.length >= CUT;
  return `“${isCut ? `${speech.slice(0, speech.lastIndexOf(" "))} …` : speech}”`;
}

/** What a search field for items says, by whether some of them have text in which it looks. */
export const searchIn = (hasText: boolean): string =>
  hasText ? "Search names and text" : "Search names";

/** Whether searching a dataset looks in more than names. */
export const hasText = ({ modalities }: Dataset): boolean =>
  Object.entries(modalities).some(([kind, n]) => n > 0 && isRead(kind as Modality));

/** How many items stand beside each other on a phone. What is read needs more room. */
export const fewestBeside = (kind: Modality | undefined): number => (isRead(kind) ? 2 : 3);
