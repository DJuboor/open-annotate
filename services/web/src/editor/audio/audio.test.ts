import { describe, expect, it } from "vitest";
import type { ObjectClass } from "../types";
import { drawBoxes, Field } from "./boxes";
import { type Colors, isFromRight, type Lane, lanesOf, Outline } from "./draw";
import { Axis } from "./look";
import { resampled } from "./own";
import { Peaks } from "./peaks";
import { Samples, type Sound } from "./samples";
import {
  joinTexts,
  nextWord,
  type Segment,
  sameVoices,
  splitText,
  stack,
  tagsIn,
  uncovered,
  viewOn,
  withUnknown,
  wordAt,
} from "./segments";
import { LEVEL, spectrum } from "./spectrum.worker";

const range = (start: number, end: number) => ({ start, end });

describe("segments", () => {
  it("are read from the right by their words and not by a tag", () => {
    expect(isFromRight("[laughter] ألو، معك المطعم. الحجز رقم A-15")).toBe(true);
    expect(isFromRight("[laughter] Hello, ألو")).toBe(false);
  });

  it("puts overlapping segments on rows of their own and reuses free rows", () => {
    const { rows, count } = stack([range(0, 10), range(5, 20), range(10, 12), range(15, 30)]);
    expect(rows).toEqual([0, 1, 0, 0]);
    expect(count).toBe(2);
  });

  it("lie together on a small screen, below each other only at the same time", () => {
    const segment = (class_id: string, start: number, end: number) =>
      ({ id: `${start}`, start, end, text: "", label: { class_id } }) as unknown as Segment;
    const segments = [segment("a", 0, 10), segment("b", 5, 20), segment("a", 12, 15)];
    const classes = ["a", "b"].map((id) => ({ id, name: id, color: "", kinds: ["segment"] }));
    const all = classes as unknown as ObjectClass[];
    const [a, b] = lanesOf(segments, all, () => true, 0, { together: true });
    expect([a!.rows, b!.rows]).toEqual([[0, 0], [1]]);
    expect([a!.top, b!.top, a!.height]).toEqual([0, 0, b!.height]);
    const apart = lanesOf(segments, all, () => true, 0);
    expect(apart[1]!.top).toBe(apart[0]!.height);
  });

  it("are judged in a view that shows all of them, and that stays where it is if it does", () => {
    const shown = (start: number, end: number) => {
      const { from, scale } = viewOn(range(start, end), { from: 1000, scale: 0.1 }, 100, 20);
      return [from, from + 100 / scale].map(Math.round);
    };
    expect(shown(1200, 1600)).toEqual([1000, 2000]);
    expect(shown(1900, 2300)).toEqual([1600, 2600]);
    expect(shown(1200, 1300)).toEqual([1100, 1400]); // only 10 pixels wide before
    expect(shown(1500, 3500)).toEqual([1300, 3700]);
    expect(shown(1900, 1900)).toEqual([1400, 2400]); // a moment, by what is around it
  });

  it("finds what no segment covers, also when segments overlap or lie inside each other", () => {
    const segments = [range(10, 50), range(20, 30), range(45, 60), range(95, 120)];
    expect(uncovered([range(0, 100)], segments, 5)).toEqual([range(0, 10), range(60, 95)]);
    expect(uncovered([range(0, 12), range(55, 70), range(110, 130)], segments, 5)).toEqual([
      range(0, 10),
      range(60, 70),
      range(120, 130),
    ]);
    expect(uncovered([range(0, 12)], [], 20)).toEqual([]);
  });

  it("divides texts at the cursor, or between words", () => {
    expect(splitText("one two three", 4)).toEqual(["one", "two three"]);
    expect(splitText("one two three", { share: 0.4 })).toEqual(["one", "two three"]);
    expect(splitText("word", { share: 0.9 })).toEqual(["word", ""]);
    expect(splitText("你好世界", { share: 0.5 })).toEqual(["你好", "世界"]);
  });

  it("joins texts with a space where the script has spaces", () => {
    expect(joinTexts(["one ", "", " two"])).toBe("one two");
    expect(joinTexts(["你好", "世界"])).toBe("你好世界");
  });
});

/** Given three calls and a fourth that only Bo drew, a review asks about that one. */
describe("boxes", () => {
  it("step back behind what a review asks about, and tell who drew which", () => {
    const drawn: string[] = [];
    const state: Record<string, unknown> = { globalAlpha: 1, lineWidth: 1 };
    const does: Record<string, unknown> = {
      measureText: () => ({ width: 10 }),
      fillText: (text: string, _: number, y: number) => drawn.push(`${text} ${y}`),
      strokeRect: (x: number) => drawn.push(`${x}: ${state.globalAlpha}`),
    };
    const ctx = new Proxy(state, {
      get: (_, key: string) => does[key] ?? state[key] ?? (() => {}),
    }) as unknown as CanvasRenderingContext2D;
    let low = 1000;
    const call = (id: string, start: number) =>
      ({ id, start, end: start + 100, band: { low, high: 4000 }, label: {} }) as Segment;
    const lane = (theirs: boolean, ...segments: Segment[]) =>
      ({ name: "Wood thrush", color: "#000", segments, theirs }) as unknown as Lane;
    const field = new Field({ from: 0, scale: 1 }, new Axis("linear", 0, null, 8000), 0, 200);
    const draw = (isAsked: boolean) => {
      drawn.length = 0;
      const now = { selected: new Set(["b"]), hovered: null, tags: new Map([["b", "Ann"], ["d", "Bo"]]) }; // biome-ignore format: one line
      const lanes = [lane(false, call("a", 0), call("b", 200)), lane(true, call("d", 230))];
      drawBoxes(ctx, field, 1000, lanes, now, (s) => s, {} as Colors, isAsked);
      return [...new Set(drawn)];
    };
    expect(draw(true)).toEqual(["0: 0.3", "200: 1", "Ann 92", "230: 1", "Bo 184"]);
    expect(draw(false)).toContain("0: 1");
    low = 100; // without room for a name below it
    expect(draw(true)).toContain("Bo 188.5");
  });
});

describe("numbered speakers", () => {
  const by = (class_id: string, start: number, end: number) =>
    ({ start, end, text: "", label: { class_id } }) as unknown as Segment;

  it("get the number that I gave the same voice, and one of their own when I do not have them", () => {
    const numbered = new Map(["s1", "s2", "s3"].map((id) => [id, "speakers"]));
    const mine = [by("s1", 0, 100), by("s2", 100, 200), by("noise", 200, 300)];
    const theirs = [by("s2", 0, 90), by("s1", 110, 200), by("s3", 200, 300), by("noise", 0, 300)];
    expect([...sameVoices(mine, theirs, numbered)]).toEqual([
      ["s2", "s1"],
      ["s1", "s2"],
      ["s3", "s3"],
    ]);
  });
});

describe("words", () => {
  const text = "one two, three";
  const segment = { start: 1000, end: 2400, text } as Segment;

  it("are found by when they are said, and one after the other", () => {
    const said = (time: number) => {
      const word = wordAt(segment, time)!;
      return text.slice(word.start, word.end);
    };
    expect([1000, 1500, 2400].map(said)).toEqual(["one", "two", "three"]);
    expect(nextWord(text, { start: 4, end: 7 }, 1)).toEqual({ start: 9, end: 14 });
    expect(nextWord(text, { start: 0, end: 3 }, -1)).toBeUndefined();
  });

  it("are told from tags, which the instructions name", () => {
    const tags = tagsIn(
      "Write [laughter] or (??), see [the guide](https://a.b).",
      "- [ ] done",
      null,
    );
    expect(tags).toEqual(["[laughter]", "(??)"]);
    const unknown = withUnknown("so [laughter] [lauhg]", tags).filter((t) => t.isUnknown);
    expect(unknown).toEqual([{ text: "[lauhg]", at: 14, isUnknown: true }]);
  });
});

/** Peaks of a recording with these amplitudes, one for each 20 ms. */
const peaks = (...loud: number[]) => new Peaks(Int8Array.from(loud.flatMap((v) => [-v, v])));
const times = (n: number, v: number) => Array<number>(n).fill(v);

describe("peaks", () => {
  it("finds the words of each person on their own channel, and not what it hears of others", () => {
    // 1 s of the first, half a second of nobody, 1 s of the second while the first one listens
    const first = [...times(50, 100), ...times(25, 0), ...times(50, 5)];
    const second = [...times(50, 5), ...times(25, 0), ...times(50, 100)];
    const blocks = [first.map((v, i) => Math.max(v, second[i]!)), first, second];
    const file = Int8Array.from(blocks.flatMap((b) => b.flatMap((v) => [-v, v])));
    const { together, channels } = Peaks.read(file, 2500);
    expect(together.sounds).toEqual([range(0, 1000), range(1500, 2500)]);
    // A little longer than what is loud, for faint beginnings and ends.
    expect(channels.map((c) => c.sounds)).toEqual([[range(0, 1080)], [range(1420, 2500)]]);
    expect(Peaks.read(file.subarray(0, 250), 2500).channels).toEqual([]);
  });

  // 500 ms quiet, 1000 ms loud, 100 ms pause, 400 ms loud, 1000 ms quiet
  const sound = [...times(25, 1), ...times(50, 40), ...times(5, 1), ...times(20, 40)];
  const recording = peaks(...sound, ...times(50, 1));

  it("tells sounds from silence and scales quiet recordings", () => {
    expect(recording.sounds).toEqual([range(500, 2000)]);
    expect(recording.gain).toBeCloseTo(1 / 40);
    expect(peaks(...times(50, 0)).sounds).toEqual([]);
    expect(peaks(...times(50, 60)).sounds).toEqual([range(0, 1000)]);
  });

  it("finds where sound begins or ends near by, also at short pauses", () => {
    expect(recording.border(560, 100)).toBe(500);
    expect(recording.border(1530, 100)).toBe(1500);
    expect(recording.border(1530, 100, true)).toBe(1600);
    expect(recording.border(1000, 100)).toBeNull();
    expect(recording.quietest(1400, 300)).toBe(1530);
  });

  it("is as high when the sound itself is drawn, also when it is quiet", () => {
    // The server has stretched the stored waveform of a recording of one hundredth of the volume.
    const stored = peaks(...times(100, 127));
    const values = new Samples(
      Float32Array.from({ length: 64_000 }, (_, i) => (i % 2 ? 0.01 : -0.01)),
    );
    const height = (samples: Sound | null) => {
      const [outline, points] = [new Outline(), [] as number[]];
      outline.read(stored, samples, { from: 0, scale: 0.1 }, 100, 1);
      const ctx = { beginPath() {}, moveTo() {}, fill() {}, lineTo: (_: number, y: number) => points.push(y) }; // biome-ignore format: a stand-in
      outline.fill(ctx as unknown as CanvasRenderingContext2D, 0, 100, 0, 50, 1);
      return Math.max(...points) - Math.min(...points);
    };
    expect(height(values)).toBeCloseTo(height(null), 0);
    expect(height(null)).toBeCloseTo(100, 0);
  });

  it("draws a quiet recording around the middle when the recorder added an offset", () => {
    const values = Float32Array.from({ length: 64_000 }, (_, i) => 0.05 + (i % 2 ? 0.001 : -0.001));
    const [low, high] = [new Float32Array(10), new Float32Array(10)];
    new Samples(values).columns(0, 100, low, high);
    expect([low[5], high[5]].map((v) => Math.round(v! * 10) / 10)).toEqual([-0.3, 0.3]);
  });

  it("keeps a single loud value visible from far away, at its time", () => {
    const far = peaks(...times(70, 1), 100, ...times(29, 1));
    const [low, high] = [new Float32Array(10), new Float32Array(10)];
    far.columns(0, 200, low, high);
    expect(high.indexOf(Math.max(...high))).toBe(7);
  });
});

describe("spectrum", () => {
  const rate = 32_000;
  const tone = (size: number, hz: number) =>
    Array.from({ length: size }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));
  it.each(["linear", "mel", "log"] as const)(
    "shows tones at their frequency and as loud as they are, one piece after the other: %s",
    (scale) => {
      const [size, rows] = [960, 100];
      const pieces = Float32Array.from([...tone(size, 2000), ...tone(size, 9000)]);
      const job = { id: 1, pieces, size, perColumn: 1, rows, rate, scale, low: 100, high: 12_000 };
      const { levels } = spectrum(job);
      const axis = new Axis(scale, 100, 12_000, rate / 2);
      [2000, 9000].forEach((hz, column) => {
        const own = Array.from({ length: rows }, (_, row) => levels[row * 2 + column]!);
        const loudest = Math.max(...own);
        const height = 1 - (own.indexOf(loudest) + 0.5) / rows;
        expect(Math.abs(height - axis.heightOf(hz))).toBeLessThan(0.02);
        expect(axis.frequencyAt(axis.heightOf(hz))).toBeCloseTo(hz);
        expect(loudest * LEVEL - 130).toBeGreaterThan(-8); // half of the full volume is -6
        expect(loudest * LEVEL - 130).toBeLessThan(-5);
      });
      const both = spectrum({ ...job, perColumn: 2 }).levels;
      const loudest = Array.from(both, (_, r) => Math.max(levels[2 * r]!, levels[2 * r + 1]!));
      const apart = both.map((level, row) => Math.abs(level - loudest[row]!));
      expect(Math.max(...apart)).toBeLessThanOrEqual(1);
    },
  );

  it("names round frequencies that do not run into each other", () => {
    expect(new Axis("linear", 0, 12_000, 16_000).marks(240)).toEqual(
      Array.from({ length: 7 }, (_, i) => i * 2000),
    );
    expect(new Axis("log", 10, 1000, 2000).marks(100)).toEqual([10, 50, 200, 1000]);
  });

  it("plays ten times slower as a tone ten times lower", () => {
    const slow = resampled(Float32Array.from(tone(4000, 4000)), 100, 0.1, 30_000);
    const ups = slow.filter((v, i) => v >= 0 && (slow[i - 1] ?? 0) < 0).length;
    expect(Math.abs(ups - (30_000 / rate) * 400)).toBeLessThanOrEqual(1);
  });

  it("draws decoded sound at its time", () => {
    const values = new Float32Array(rate);
    values[rate / 2] = 0.8;
    const [low, high] = [new Float32Array(100), new Float32Array(100)];
    new Samples(values).columns(0, 10, low, high);
    expect(high.findIndex((v) => v > 0.5)).toBe(49);
    expect(high[51]).toBe(0);
  });
});

describe("boxes", () => {
  // A second is 100 pixels wide, and 10 kHz are 200 high, from 50 on.
  const field = new Field({ from: 0, scale: 0.1 }, new Axis("linear", 0, 10_000, 16_000), 50, 200);
  const box = { start: 1000, end: 2000, band: { low: 2000, high: 6000 } };
  const segment = (id: string, area: object) => ({ id, ...area }) as unknown as Segment;

  it("are found by their edges, also where one lies over another", () => {
    expect(field.sidesAt(box, 101, 131, 5)).toEqual({ x: "start", y: "high" });
    expect(field.sidesAt(box, 150, 209, 5)).toEqual({ y: "low" });
    expect(field.sidesAt(box, 150, 170, 5)).toEqual({});
    expect(field.sidesAt(box, 150, 220, 5)).toBeNull();
    const inner = { start: 1300, end: 1600, band: { low: 3000, high: 4000 } };
    const both = [segment("outer", box), segment("inner", inner)];
    expect(field.closest(both, 135, 175, 5)?.id).toBe("inner");
    expect(field.closest(both, 105, 175, 5)?.id).toBe("outer");
  });

  it("are moved and sized, stay in the recording, and turn over when an edge passes the other", () => {
    const right = field.dragged(box, { x: "end", y: "high" }, { ms: 500, y: -20 }, 5000);
    expect(right).toEqual({ start: 1000, end: 2500, band: { low: 2000, high: 7000 } });
    const moved = field.dragged(box, {}, { ms: -3000, y: 100 }, 5000);
    expect(moved).toMatchObject({ start: 0, end: 1000, band: { low: 0 } });
    expect(moved.band!.high).toBeCloseTo(4000);
    const turned = field.dragged(box, { y: "low" }, { ms: 0, y: -120 }, 5000);
    expect(turned.band!.low).toBeCloseTo(6000);
    expect(turned.band!.high).toBeCloseTo(8000);
  });
});
