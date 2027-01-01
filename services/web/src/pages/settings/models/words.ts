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
  { task, kinds = [], interactive, classes = [] }: Capability,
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
      return "writes down speech";
    case "ocr":
      return `reads the text in ${things}`;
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
