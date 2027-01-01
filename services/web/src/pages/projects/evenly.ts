/** The same number of each kind, such as of each tag, in words. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import type { Way } from "../explore/data";

/** What is the same in a group of the map of a way. */
const ALIKE: Record<Way, [one: string, many: string]> = {
  voice: ["voice", "voices"],
  words: ["group of similar words", "groups of similar words"],
  sound: ["group of similar sounds", "groups of similar sounds"],
  look: ["group that looks alike", "groups that look alike"],
  shape: ["group of similar curves", "groups of similar curves"],
};

/** "metadata:weather" → what one kind is called, and several. */
function kindOf(evenly: string): [one: string, many: string] {
  if (evenly === "tag") return ["tag", "tags"];
  if (evenly === "folder") return ["folder", "folders"];
  if (evenly === "region") return ["group of the map", "groups of the map"];
  if (evenly.startsWith("region:")) return ALIKE[evenly.slice("region:".length) as Way];
  const field = evenly.replace("metadata:", "");
  return [`value of ${field}`, `values of ${field}`];
}

export const eachOf = (evenly: string): string => `the same number of each ${kindOf(evenly)[0]}`;

/** What comes of it: "16 of each of 18 tags, all 12 of ship. 4 items without a tag stay out". */
export function spreadInWords({ kinds, without }: Schemas["Spread"], evenly: string): string {
  const [one, many] = kindOf(evenly);
  const taken = kinds.filter((k) => k.taken);
  const most = Math.max(...taken.map((k) => k.taken), 0);
  // What every kind gives that could give more.
  const least = Math.min(most, ...taken.filter((k) => k.taken < k.items).map((k) => k.taken));
  const full = taken.filter((k) => k.taken >= least);
  const short = taken.filter((k) => k.taken < least);
  const none = kinds.length - taken.length;
  const each =
    least === most
      ? count(most)
      : `${count(least)} ${most - least === 1 ? "or" : "to"} ${count(most)}`;
  const parts = [
    full.length > 0 && `${each} of each of ${plural(full.length, one, many)}`,
    ...(short.length > 3
      ? [`all of ${count(short.length)} with fewer`]
      : short.map((k) => `all ${count(k.items)} of ${k.name ?? "a group without a name"}`)),
    none > 0 && `none of ${count(none)} more`,
  ].filter(Boolean);
  const left =
    without &&
    `${plural(without, "item")} without a ${one} ${without === 1 ? "stays" : "stay"} out`;
  return [parts.join(", "), left].filter(Boolean).join(". ");
}
