/** Pitch, formants and loudness as lines over the spectrogram, and their values at any time. */
import type { Axis } from "./look";
import type { Sound } from "./samples";
import type { Range } from "./segments";
import type { TapeView } from "./tape";
import { FORMANTS, MARGIN, stepsFor, type Voice, type VoiceRanges } from "./voice";
import type { VoiceDone, VoiceJob } from "./voice.worker";

export const LINES = ["pitch", "formants", "loudness"] as const;
export type Line = (typeof LINES)[number];

const PART = 5000; // ms that are measured at once
/** What is in sight at most, in ms, or the lines would only be noise. */
export const MOST_IN_SIGHT = 120_000;
const AGAIN = 3000; // ms before a part that did not come is asked for again
const DECIBELS = 50; // from the bottom to the top
const FAINT = 20; // pixels for five values of a formant, below which the dots get smaller

/** What is heard at one moment. */
export interface Reading {
  pitch: number | null;
  /** The lowest first. */
  formants: (number | null)[];
  loudness: number | null;
}

type Part = Voice | { failedAt: number } | "asked";
const isVoice = (part: Part | undefined): part is Voice => !!part && typeof part === "object" && "pitch" in part; // biome-ignore format: one thought
const known = (value: number | undefined) => (value === undefined || Number.isNaN(value) ? null : value); // biome-ignore format: one thought

export class Curves {
  private readonly worker = new Worker(new URL("./voice.worker.ts", import.meta.url), {
    type: "module",
  });
  private readonly waiting = new Map<number, (done: VoiceDone) => void>();
  private jobs = 0;
  private busy = false;
  private parts = new Map<number, Part>();

  constructor(
    private readonly sound: Sound,
    readonly ranges: VoiceRanges,
    private readonly duration: number,
    /** The highest value in the whole recording, or how a part of it compares with the loudest. */
    private readonly loudest: number | ((part: Range) => number),
    private readonly redraw: () => void,
  ) {
    this.worker.onmessage = ({ data }: MessageEvent<VoiceDone>) => {
      this.waiting.get(data.id)?.(data);
      this.waiting.delete(data.id);
    };
  }

  destroy(): void {
    this.worker.terminate();
  }

  private async measured(n: number): Promise<Voice> {
    const { rate } = this.sound;
    const before = Math.round(MARGIN * rate);
    const seconds = Math.min(PART, this.duration - n * PART) / 1000;
    const start = Math.round((n * PART * rate) / 1000) - before;
    const sound = await this.sound.read(start, Math.round(seconds * rate) + 2 * before);
    const id = ++this.jobs;
    const { ranges } = this;
    let { loudest } = this;
    if (typeof loudest === "function") {
      const here = sound.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
      loudest = here / (loudest({ start: n * PART, end: n * PART + 1000 * seconds }) || 1);
    }
    const job: VoiceJob = { id, sound, rate, from: before, seconds, ranges, loudest };
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.worker.postMessage(job, [sound.buffer]);
    });
  }

  /** One part after the other, those in sight first. */
  private askFor(first: number, last: number): void {
    const wanted = Array.from({ length: 2 * (last - first + 1) }, (_, i) => first + i);
    const now = performance.now();
    const next = wanted.find((n) => {
      const part = this.parts.get(n);
      return n * PART < this.duration && (!part || (typeof part === "object" && "failedAt" in part && now - part.failedAt > AGAIN)); // biome-ignore format: one thought
    });
    if (next === undefined || this.busy) return;
    this.busy = true;
    this.parts.set(next, "asked");
    this.measured(next)
      .then(
        (voice) => this.parts.set(next, voice),
        () => this.parts.set(next, { failedAt: performance.now() }),
      )
      .finally(() => {
        this.busy = false;
        this.redraw();
      });
  }

  /** The value that is closest to a time. Call it again after a redraw when it is null. */
  at(ms: number): Reading | null {
    const part = this.parts.get(Math.floor(ms / PART));
    if (!isVoice(part)) return null;
    return this.reading(part, (ms % PART) / 1000);
  }

  private reading({ pitch, formants, loudness }: Voice, seconds: number): Reading {
    const steps = stepsFor(this.ranges);
    const at = (values: Float32Array, step: number, each = 1, k = 0) => {
      const last = values.length / each - 1;
      return known(values[Math.max(0, Math.min(last, Math.floor(seconds / step))) * each + k]);
    };
    return {
      pitch: at(pitch, steps.pitch),
      formants: Array.from({ length: FORMANTS }, (_, k) => at(formants, steps.formants, FORMANTS, k)), // biome-ignore format: one thought
      loudness: at(loudness, steps.loudness),
    };
  }

  /** Of a whole stretch: the mean of the pitch and the loudness, and the formants in its middle. */
  async over({ start, end }: Range): Promise<Reading> {
    const steps = stepsFor(this.ranges);
    const [first, last] = [Math.floor(start / PART), Math.floor(Math.max(start, end - 1) / PART)];
    let [hz, voiced, power, heard] = [0, 0, 0, 0];
    let middle: Reading | null = null;
    const half = Math.min((start + end) / 2, this.duration - 1);
    for (let n = first; n <= last; n++) {
      let part = this.parts.get(n);
      if (!isVoice(part)) {
        part = await this.measured(n);
        this.parts.set(n, part);
      }
      const inside = (values: Float32Array, step: number, take: (value: number) => void) => {
        const from = Math.max(0, Math.ceil((start - n * PART) / 1000 / step - 0.5));
        const to = Math.min(values.length, Math.ceil((end - n * PART) / 1000 / step - 0.5));
        for (let i = from; i < to; i++) if (!Number.isNaN(values[i]!)) take(values[i]!);
      };
      inside(part.pitch, steps.pitch, (value) => {
        hz += value;
        voiced++;
      });
      inside(part.loudness, steps.loudness, (value) => {
        power += 10 ** (value / 10);
        heard++;
      });
      if (Math.floor(half / PART) === n) middle = this.reading(part, (half % PART) / 1000);
    }
    return {
      pitch: voiced ? hz / voiced : end - start < 1000 * steps.pitch ? (middle?.pitch ?? null) : null, // biome-ignore format: one thought
      formants: middle?.formants ?? [],
      loudness: heard ? 10 * Math.log10(power / heard) : (middle?.loudness ?? null),
    };
  }

  draw(
    ctx: CanvasRenderingContext2D,
    view: TapeView,
    width: number,
    top: number,
    height: number,
    axis: Axis,
    lines: ReadonlySet<Line>,
    colors: Record<Line, string> & { behind: string },
    ratio: number,
  ): void {
    const until = Math.min(this.duration, view.from + width / view.scale);
    if (until - view.from > MOST_IN_SIGHT) return;
    const [first, last] = [Math.floor(view.from / PART), Math.floor((until - 1) / PART)];
    this.askFor(first, last);
    const steps = stepsFor(this.ranges);
    const x = (n: number, i: number, step: number) =>
      (n * PART + (i + 0.5) * step * 1000 - view.from) * view.scale;
    const inSight = Array.from({ length: last - first + 1 }, (_, i) => first + i).flatMap((n) => {
      const part = this.parts.get(n);
      return isVoice(part) ? [{ n, part }] : [];
    });
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, width, height);
    ctx.clip();

    if (lines.has("formants")) {
      const size = Math.max(1, Math.min(1.5, (view.scale * steps.formants * 5000) / FAINT + 0.5));
      // Where the sound is much weaker than a voice, what is found are no formants of one.
      const dots = (each: number, color: string) => {
        ctx.fillStyle = color;
        for (const { n, part } of inSight) {
          const loud = this.loudIn(part) - 30;
          const count = part.formants.length / FORMANTS;
          const every = Math.max(1, Math.floor(1 / (view.scale * steps.formants * 1000) / ratio));
          for (let i = 0; i < count; i += every) {
            const at = x(n, i, steps.formants);
            if (at < -4 || at > width + 4) continue;
            const level = part.loudness[Math.floor((i * steps.formants) / steps.loudness)];
            if (level !== undefined && level < loud) continue;
            for (let k = 0; k < FORMANTS; k++) {
              const hz = part.formants[i * FORMANTS + k]!;
              if (!(hz >= axis.low && hz <= axis.high)) continue;
              const y = top + height * (1 - axis.heightOf(hz));
              ctx.fillRect(at - each, y - each, 2 * each, 2 * each);
            }
          }
        }
      };
      dots(size + 0.6, colors.behind);
      dots(size, colors.formants);
    }

    const line = (which: "pitch" | "loudness", heightOf: (value: number) => number) => {
      ctx.beginPath();
      let isOpen = false;
      let before = -1;
      for (const { n, part } of inSight) {
        if (n !== before + 1) isOpen = false;
        before = n;
        part[which].forEach((value, i) => {
          if (Number.isNaN(value)) {
            isOpen = false;
            return;
          }
          const [at, y] = [x(n, i, steps[which]), top + height * (1 - heightOf(value))];
          if (!isOpen) ctx.moveTo(at - 0.5, y);
          ctx.lineTo(at, y);
          isOpen = true;
        });
      }
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = colors.behind;
      ctx.lineWidth = 4.5;
      ctx.stroke();
      ctx.strokeStyle = colors[which];
      ctx.lineWidth = 2;
      ctx.stroke();
    };
    const { floor, ceiling } = this.ranges;
    if (lines.has("loudness") && inSight.length) {
      const most = this.most;
      line("loudness", (dB) => Math.max(0.01, 1 - (most - dB) / DECIBELS));
    }
    if (lines.has("pitch")) line("pitch", (hz) => (hz - floor) / (ceiling - floor));
    ctx.restore();
  }

  private loudIn(part: Voice): number {
    return part.loudness.reduce((most, v) => Math.max(most, v), 0);
  }
  /** The top of the scale for loudness, which goes up in steps, so that the line stays where it is. */
  private get most(): number {
    let most = 0;
    for (const part of this.parts.values())
      if (isVoice(part)) most = Math.max(most, this.loudIn(part));
    return Math.ceil(most / 10) * 10;
  }

  /** What the top and the bottom stand for, for the right side. */
  scaleOf(line: Line): [string, string] | null {
    const { floor, ceiling } = this.ranges;
    if (line === "pitch") return [`${ceiling} Hz`, `${floor} Hz`];
    return line === "loudness" ? [`${this.most} dB`, `${this.most - DECIBELS} dB`] : null;
  }
}
