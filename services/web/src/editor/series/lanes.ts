/**
 * The lanes that a project shows of every recording: which channel each one finds in this one, and
 * sets of lanes to begin from. What is measured and written as "EEG F4-Ref", "F4" or "F4." is the
 * same electrode, and A1 is the old name of M1.
 */
import type { Schemas } from "@/api/client";
import type { Channel } from "./copy";

export type ProjectLane = Schemas["Lane"];
export type LaneSource = Schemas["LaneSource"];

const KIND = /^(EEG|EOG|ECG|EKG|EMG|LEAD)[\s:_-]+(?=\S)/;
const REFERENCE = /(\s*[-_]\s*(REF|LE|AVG|AV)|\s+REF)$/;
const ELECTRODE = "(?:FP|AF|FC|FT|CP|TP|PO|[FCTPOAME])(?:\\d{1,2}|Z)";
const PAIR = new RegExp(`^(${ELECTRODE})(${ELECTRODE})$`);
const RENAMED: Record<string, string> = {
  ...{ A1: "M1", A2: "M2", T3: "T7", T4: "T8", T5: "P7", T6: "P8", EKG: "ECG" },
};

/** What is left of a name when everything is gone that files write differently. */
export function plain(name: string): string {
  const bare = name.trim().toUpperCase().replace(REFERENCE, "").replace(KIND, "");
  return bare
    .split(/[^A-Z0-9%]+/)
    .flatMap((word) => PAIR.exec(word)?.slice(1) ?? [word])
    .map((word) => RENAMED[word] ?? word)
    .join("");
}

/** A lane with what it is made of in one recording. */
export interface Planned {
  lane: ProjectLane;
  /** Channels with their weights: the one that is shown, and then what is taken away. */
  parts: { channel: number; weight: number }[];
  unit: string | null;
  /** The name of the channel, when that is not the name of the lane. */
  found: string | null;
  /** Why it cannot be shown. */
  problem: "missing" | "rates" | null;
}

const VOLTS: Record<string, number> = { V: 1e6, MV: 1e3, UV: 1, NV: 1e-3 };
export const volts = (unit: string | null | undefined): number | undefined =>
  unit ? VOLTS[unit.replace(/[µμ]/, "u").toUpperCase()] : undefined;
/** How many of one unit are one of another. */
const factor = (from: string | null, to: string | null): number =>
  (volts(from) ?? 1) / (volts(from) ? (volts(to) ?? volts(from)!) : 1);

/** Finds for each lane the first of its sources that a recording has. */
export function planned(lanes: readonly ProjectLane[], channels: readonly Channel[]): Planned[] {
  const byName = new Map<string, number>();
  for (const [i, { name }] of channels.entries())
    for (const key of [`=${name}`, plain(name)]) if (!byName.has(key)) byName.set(key, i);
  const find = (name: string) => byName.get(`=${name}`) ?? byName.get(plain(name));
  return lanes.map((lane): Planned => {
    const none = { lane, parts: [], unit: lane.unit ?? null, found: null };
    if (lane.shows === "rate") return { ...none, unit: "/min", problem: null };
    let problem: Planned["problem"] = "missing";
    for (const { channel: name, minus = [] } of lane.sources ?? []) {
      const channel = find(name);
      const others = minus.flatMap((m) => find(m) ?? []);
      if (
        channel === undefined ||
        (minus.length > 2 ? !others.length : others.length < minus.length)
      )
        continue;
      if (others.some((o) => channels[o]!.clock !== channels[channel]!.clock)) {
        problem = "rates";
        continue;
      }
      const own = channels[channel]!.unit?.replace(/^uV$/, "µV") ?? null;
      const unit = volts(own) && volts(lane.unit) ? lane.unit! : own;
      const weigh = (c: number, by: number) => ({
        channel: c,
        weight: by * factor(channels[c]!.unit, unit),
      });
      const parts = [weigh(channel, 1), ...others.map((o) => weigh(o, -1 / others.length))];
      const away =
        others.length > 2 ? "the average" : others.map((o) => channels[o]!.name).join(", ");
      const said = [channels[channel]!.name, away].filter(Boolean).join(" − ");
      return { lane, parts, unit, found: said === lane.name ? null : said, problem: null };
    }
    return { ...none, problem };
  });
}

/** What is done to a lane, in words: "0.3 to 35 Hz, without 50 Hz". */
export function filtersOf({ high_pass: high, low_pass: low, notch }: ProjectLane): string {
  const range = high && low ? `${high} to ${low} Hz` : high ? `From ${high} Hz` : "";
  const hum = notch ? `without ${notch} Hz` : "";
  return [range || (low ? `Up to ${low} Hz` : ""), hum].filter(Boolean).join(", ");
}

// --- Sets to begin from --------------------------------------------------------------------------

/** One electrode minus another, where a file may have that already. */
const between = (one: string, other: string): LaneSource[] => [
  { channel: `${one}-${other}` },
  { channel: one, minus: [other] },
];
const EEG = { high_pass: 0.5, low_pass: 70, unit: "µV", scale: 100 };
const CHAINS = [
  "Fp1 F7 T7 P7 O1",
  "Fp1 F3 C3 P3 O1",
  "Fz Cz Pz",
  "Fp2 F4 C4 P4 O2",
  "Fp2 F8 T8 P8 O2",
].map((chain) => chain.split(" "));
const ELECTRODES = "Fp1 Fp2 F7 F3 Fz F4 F8 T7 C3 Cz C4 T8 P7 P3 Pz P4 P8 O1 O2".split(" ");
const LEADS = "I II III aVR aVL aVF V1 V2 V3 V4 V5 V6".split(" ");

const lane = (name: string, sources: LaneSource[], more: Partial<ProjectLane>): ProjectLane => ({
  ...{ name, shows: "line", sources, size: 1, classes: [] },
  ...more,
});

/** From front to back: each electrode minus the next one. */
export const bipolar = (): ProjectLane[] =>
  CHAINS.flatMap((chain) =>
    chain.slice(1).map((next, i) => lane(`${chain[i]}-${next}`, between(chain[i]!, next), EEG)),
  );

/** Each electrode minus the mean of all. */
export const average = (): ProjectLane[] =>
  ELECTRODES.map((name) => lane(name, [{ channel: name, minus: ELECTRODES }], EEG));

/** The twelve leads in the order of a printed ECG. 0.5 Hz leaves the ST segment as it is here. */
export const leads = (): ProjectLane[] =>
  LEADS.map((name) =>
    lane(name, [{ channel: name }, ...(name === "II" ? [{ channel: "MLII" }] : [])], {
      ...{ high_pass: 0.5, low_pass: 150, unit: "mV", scale: [-1.5, 2] },
    }),
  );

/** Every channel as it is, to change what should be different. */
export const everyChannel = (channels: readonly Channel[]): ProjectLane[] =>
  channels.map(({ name }) => lane(name, [{ channel: name }], {}));
