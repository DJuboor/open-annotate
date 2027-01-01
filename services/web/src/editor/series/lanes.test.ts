import { expect, it } from "vitest";
import type { Channel } from "./copy";
import { average, bipolar, leads, plain, planned } from "./lanes";

const channel = (name: string, unit: string | null = "uV", clock = 0): Channel => ({
  ...{ name, unit, clock, offset: 0, low: 0, high: 1, typical: [0, 1] },
});
const lane = (sources: { channel: string; minus?: string[] }[], unit: string | null = "µV") => ({
  ...{ name: "Lane", shows: "line" as const, size: 1, classes: [], unit },
  sources: sources.map((s) => ({ minus: [], ...s })),
});

it("knows an electrode by every name that files give it", () => {
  for (const name of ["EEG F4-Ref", "F4", "f4.", "F4..", "EEG F4-LE", "F4 - REF"])
    expect(plain(name)).toBe("F4");
  expect(plain("C4A1")).toBe(plain("EEG C4-M1"));
  expect(plain("T3-T5")).toBe("T7P7");
  expect(plain("ECG II")).toBe("II");
  expect(plain("EKG")).toBe("ECG");
  expect(plain("EEG Fpz-Cz")).toBe("FPZCZ");
  expect(plain("SpO2")).toBe("SPO2");
});

it("takes the first source that a recording has, and says what it does not have", () => {
  const channels = [channel("EEG F3-Ref"), channel("EEG A2-Ref", "mV"), channel("SpO2", "%", 1)];
  const f4 = [{ channel: "F4", minus: ["M1"] }];
  const found = planned(
    [
      lane([...f4, { channel: "F3", minus: ["M2"] }]),
      lane(f4),
      lane([{ channel: "F3", minus: ["SpO2"] }]),
    ],
    channels,
  );
  expect(found.map((p) => p.problem)).toEqual([null, "missing", "rates"]);
  expect(found[0]!.parts).toEqual([
    { channel: 0, weight: 1 },
    { channel: 1, weight: -1000 }, // in mV, and the lane is in µV
  ]);
  expect(found[0]!.found).toBe("EEG F3-Ref − EEG A2-Ref");
});

it("takes the mean of the electrodes that are there, but needs both of two", () => {
  const channels = ["Fp1", "F3", "C3", "M1"].map((n) => channel(n));
  const mean = average().filter((l) => l.name === "F3");
  expect(planned(mean, channels)[0]!.parts).toHaveLength(4); // itself, and the mean of three
  const linked = [{ channel: "F3", minus: ["M1", "M2"] }];
  expect(planned([lane(linked)], channels)[0]!.problem).toBe("missing");
  expect(bipolar()).toHaveLength(18);
  expect(
    leads()
      .map((l) => l.name)
      .join(" "),
  ).toBe("I II III aVR aVL aVF V1 V2 V3 V4 V5 V6");
});
