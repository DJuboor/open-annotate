/** What models can do and what they cost, in words. */
import type { Schemas } from "@/api/client";
import { count, listed } from "@/lib/format";
import { hostOf, presetOf } from "./presets";

type Capability = Schemas["Capability"];

const THINGS: Record<string, string> = {
  text: "texts",
  chat: "chats",
  image: "pictures",
  video: "video",
  audio: "recordings",
  document: "documents",
  pointcloud: "point clouds",
  series: "time series",
  volume: "medical images",
};
const LINES = new Set(["span", "segment"]);

function phrase(
  { task, modalities, kinds = [], interactive, classes = [] }: Capability,
  things: string,
): string {
  switch (task) {
    case "classify":
      return `answers questions about ${things}`;
    case "detect":
      // A model that was trained here knows only these.
      if (classes.length) {
        const names = classes.slice(0, 4).map((c) => c.name);
        const others = classes.length - names.length;
        return `finds ${listed(others ? [...names, `${others} more`] : names)} in ${things}`;
      }
      if (things === THINGS.audio) return `finds sounds by their names in ${things}`;
      if (kinds.length && kinds.every((k) => k === "span"))
        return `marks names and other words in ${things}`;
      return kinds.length && kinds.every((k) => LINES.has(k))
        ? `marks passages in ${things}`
        : `finds objects by their description in ${things}`;
    case "segment":
      return interactive
        ? `outlines what you click on in ${things}`
        : `outlines objects in ${things}`;
    case "track":
      return `follows objects through ${things}`;
    case "transcribe":
      // The SDK says this of every model that only marks passages, such as the stages of sleep.
      return modalities.includes("series") ? `marks passages in ${things}` : "writes down speech";
    case "ocr":
      return `reads the text in ${things}`;
    case "layout":
      return `finds the blocks of ${things} and their order`;
    case "read":
      return `reads tables, formulas and text in ${things}`;
    case "embed":
      return `finds similar ${things}`;
    case "chat":
      return "answers what you ask while labeling";
    case "reply":
      return "answers in conversations";
  }
}

/** One phrase for each thing a model can do, such as "answers questions about texts and chats". */
export function abilities({
  capabilities,
  trains,
}: Pick<Schemas["ModelOut"], "capabilities" | "trains">): string[] {
  const merged = new Map<string, { capability: Capability; modalities: Set<string> }>();
  for (const capability of capabilities) {
    const key = phrase(capability, "");
    const found = merged.get(key) ?? { capability, modalities: new Set() };
    for (const m of capability.modalities) found.modalities.add(m);
    merged.set(key, found);
  }
  const phrases = [...merged.values()].map(({ capability, modalities }) =>
    phrase(capability, listed([...modalities].map((m) => THINGS[m] ?? m))),
  );
  return trains ? [...phrases, "trains a model on the labels of a project"] : phrases;
}

/** "a", "b" → A, and b */
export function sentence(phrases: string[]): string {
  const text = phrases.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type Model = Schemas["ModelOut"];

/** Whether a model gets ready by itself, so that nobody has to do anything but wait. */
export const isStarting = (m: Pick<Model, "downloading" | "included" | "capabilities">): boolean =>
  m.downloading ? !m.downloading.problem : m.included && !m.capabilities.length;

/** What a model that is starting does at the moment. */
export function starting({ downloading, kind }: Model): string {
  if (downloading) return downloads(downloading);
  return kind === "openai"
    ? "It does not answer yet. The first start downloads several gigabytes, which can take a while. OpenAnnotate asks again every minute."
    : "It does not answer yet. OpenAnnotate asks again every minute.";
}

/** How far a model server is, and what keeps it. */
export function downloads({ done_mb, total_mb, problem }: Schemas["Downloading"]): string {
  const gigabytes = (mb: number) => (mb / 1000).toFixed(1);
  const far = `${gigabytes(done_mb)} of ${gigabytes(total_mb)} GB.`;
  return problem
    ? `It has ${far} ${problem}. It tries again every minute.`
    : `Downloading its models, ${far}`;
}

/** What a model server computes on, such as "NVIDIA GeForce RTX 4090, 24 GB". */
export function runsOn({ device, card }: Pick<Model, "device" | "card">): string | null {
  switch (device) {
    case "cuda":
      if (!card) return "an NVIDIA card";
      return card.memory_gb ? `${card.name}, ${card.memory_gb} GB` : card.name;
    case "mps":
      return card ? `the graphics card of an ${card.name}` : "the graphics card of a Mac";
    case "cpu":
      return "the processor, which is slow";
    default:
      return null;
  }
}

const PRIVATE =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1|\[?f[cd]|host\.docker\.internal$)|\.(local|internal|lan)$/i;

/** Whether an address is inside of the network, as far as its name tells. */
export const isNearby = (url: string): boolean => {
  const host = hostOf(url);
  return PRIVATE.test(host) || !host.includes(".");
};

/** Whether a model came with the installation. Nobody connects, changes or pays it. */
export const isBuiltIn = ({ kind }: { kind: string }): boolean => kind === "built-in";

/** Where the data goes. things is what is sent, such as "Texts". */
export function destination(url: string, things = "Items"): string {
  const host = hostOf(url);
  return isNearby(url)
    ? `${things} are sent to ${host}, inside your network.`
    : `${things} are sent to ${host}.`;
}

/** Dollars for reading this many tokens, or null when nobody can say. 0 on an own machine. */
export function costOf(
  connection: { kind: string; url: string },
  tokens: number | null,
): number | null {
  const price = presetOf(connection)?.price;
  return price == null || tokens == null ? null : (tokens * price) / 1_000_000;
}

export function dollars(amount: number): string {
  if (amount < 0.01) return "less than $0.01";
  return `about $${amount < 100 ? amount.toFixed(2) : count(amount)}`;
}
