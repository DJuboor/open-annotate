/**
 * What runs from left to right, in the numbers of the file: dates, times since the start, or
 * something else such as nanometres. Labels count milliseconds from the first sample.
 */
import { count, LOCALE } from "@/lib/format";
import type { Axis } from "./copy";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEPS = [
  ...[1, 2, 5, 10, 15, 30].map((n) => n * SECOND),
  ...[1, 2, 5, 10, 15, 30].map((n) => n * MINUTE),
  ...[1, 2, 3, 6, 12].map((n) => n * HOUR),
  ...[1, 2, 5, 10].map((n) => n * DAY),
];
/** Months between two lines of the ruler, when days are too close to each other. */
const MONTHS = [1, 2, 3, 6, 12, 24, 60, 120, 1200];

/** 1, 2 or 5 times a power of ten that is not smaller. */
function roundUp(least: number): number {
  const power = 10 ** Math.floor(Math.log10(least));
  return [1, 2, 5, 10].map((n) => n * power).find((n) => n >= least * 0.999)!;
}
/** Digits after the point that tell steps of a size apart. */
const digitsOf = (step: number): number =>
  Math.max(0, Math.min(9, -Math.floor(Math.log10(step) + 1e-9)));

const day = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric", timeZone: "UTC" });
const dayWithYear = new Intl.DateTimeFormat(LOCALE, {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const month = new Intl.DateTimeFormat(LOCALE, { month: "short", timeZone: "UTC" });
const monthWithYear = new Intl.DateTimeFormat(LOCALE, {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const two = (n: number): string => String(n).padStart(2, "0");
/** 3_723_450 → 1:02:03.45 with two digits. Dates write the hour with two digits, also at night. */
function clock(ms: number, digits: number, ofDay = false): string {
  const sign = ms < 0 ? "-" : "";
  const unit = 10 ** digits;
  const all = Math.round((Math.abs(ms) / SECOND) * unit);
  const whole = Math.floor(all / unit);
  const [hours, minutes, seconds] = [
    Math.floor(whole / 3600),
    Math.floor(whole / 60) % 60,
    whole % 60,
  ];
  const rest = digits ? `.${String(all % unit).padStart(digits, "0")}` : "";
  if (ofDay) return `${two(hours % 24)}:${two(minutes)}:${two(seconds)}${rest}`;
  const front = hours ? `${hours}:${two(minutes)}` : minutes;
  return `${sign}${front}:${two(seconds)}${rest}`;
}

export interface Tick {
  ms: number;
  text: string;
  /** A new day begins here. */
  strong?: boolean;
}

export class Scale {
  /** The first number of the file, in milliseconds. */
  private readonly start: number;

  constructor(
    readonly axis: Axis,
    /** Whether times are those of the clock on the wall, where the file says when it began. */
    private readonly byClock = false,
  ) {
    this.start = Number(axis.start ?? 0) * axis.ms!;
  }

  /** Whether the file says at what time of the day it began, and not on which day. */
  get hasClock(): boolean {
    return this.axis.kind === "time" && this.axis.clock_ms != null;
  }
  private get isClock(): boolean {
    return this.byClock && this.hasClock;
  }

  get isTime(): boolean {
    return this.axis.kind === "date" || this.axis.kind === "time";
  }
  /** What the numbers are when they are no time: "Wavelength, nm". */
  get title(): string {
    const { kind, name, unit } = this.axis;
    if (this.isTime) return "";
    if (kind === "row") return "Row";
    return [name, unit].filter(Boolean).join(", ");
  }

  /** Where the scale starts to count: midnight for dates and times of the day, else zero. */
  private get zero(): number {
    if (this.isClock) return this.axis.clock_ms!;
    return this.axis.kind === "date" ? (this.axis.epoch_ms ?? 0) : this.start;
  }

  /** The lines of the ruler between two times, about so many milliseconds apart. */
  ticks(from: number, to: number, apart: number): Tick[] {
    const { kind, ms } = this.axis;
    const unit = this.isTime ? 1 : ms!;
    const least = apart / unit;
    if (kind === "date" && least > 10 * DAY) return this.months(from, to, least);
    const step =
      unit *
      (this.isTime && least >= 500
        ? (STEPS.find((s) => s >= least) ?? roundUp(least / DAY) * DAY)
        : roundUp(least));
    const first = Math.ceil((from + this.zero) / step - 1e-6);
    const ticks: Tick[] = [];
    for (let n = first; n * step - this.zero <= to && ticks.length < 200; n++) {
      const at = n * step - this.zero;
      if (kind !== "date") {
        ticks.push({ ms: at, text: this.isTime ? this.onRuler(at, step) : this.number(at, step) });
        continue;
      }
      const midnight = Math.abs((n * step) / DAY - Math.round((n * step) / DAY)) < 1e-9;
      ticks.push({
        ms: at,
        strong: midnight,
        text: midnight ? day.format(n * step) : this.ofDay(at, step),
      });
    }
    return ticks;
  }

  /** Lines at the first days of months. The first one and those of January say the year. */
  private months(from: number, to: number, apart: number): Tick[] {
    const step = MONTHS.find((n) => n * 30 * DAY >= apart) ?? MONTHS.at(-1)!;
    const begin = new Date(from + this.zero);
    const first = Math.ceil((begin.getUTCFullYear() * 12 + begin.getUTCMonth()) / step);
    const ticks: Tick[] = [];
    for (let n = first; ticks.length < 200; n++) {
      const date = Date.UTC(Math.floor((n * step) / 12), (n * step) % 12);
      if (date - this.zero > to) break;
      if (date - this.zero < from) continue;
      const strong = (n * step) % 12 === 0;
      const text = strong || !ticks.length ? monthWithYear.format(date) : month.format(date);
      ticks.push({ ms: date - this.zero, strong, text });
    }
    return ticks;
  }

  private ofDay(at: number, step: number): string {
    const time = clock(
      at + this.zero - Math.floor((at + this.zero) / DAY) * DAY,
      digitsOf(step / SECOND),
      true,
    );
    return step >= MINUTE ? time.slice(0, 5) : time;
  }

  private onRuler(at: number, step: number): string {
    return this.isClock ? this.ofDay(at, step) : this.at(at, step);
  }

  private number(ms: number, step: number): string {
    const value = Number(this.axis.start ?? 0) + ms / this.axis.ms!;
    const digits = digitsOf(step / this.axis.ms!);
    return digits ? value.toFixed(digits) : count(Math.round(value));
  }

  /** One time, exact enough to tell steps of a size apart: 1:02:03.45, or 512.4 nm. */
  at(ms: number, step: number): string {
    if (this.axis.kind === "date" || this.isClock) return this.ofDay(ms, Math.min(step, SECOND));
    if (!this.isTime) return this.number(ms, step);
    return clock(ms + this.start, digitsOf(step / SECOND));
  }

  /**
   * The time that somebody typed, such as 22:47 or 1:02:03.5, or null when it is none. Where nothing
   * is a time, the number.
   *
   * @param after Of a time of the day that comes again the next night, the first one from here on.
   */
  read(text: string, after: number, length: number): number | null {
    if (!this.isTime) {
      const value = Number(text.replace(",", ".")) - Number(this.axis.start ?? 0);
      const ms = value * this.axis.ms!;
      return text.trim() && ms >= 0 && ms <= length ? ms : null;
    }
    const parts = text.trim().replace(",", ".").split(":");
    if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p)))
      return null;
    const [a, b, c = 0] = parts.map(Number) as [number, number, number?];
    const ofDay = this.axis.kind === "date" || this.isClock;
    // 22:47 is in hours, and a time since the start with two numbers in minutes, as it is written.
    const typed =
      ofDay || parts.length === 3 ? a * HOUR + b * MINUTE + c * SECOND : a * MINUTE + b * SECOND;
    if (!ofDay)
      return typed - this.start >= 0 && typed - this.start <= length ? typed - this.start : null;
    const first = (((typed - this.zero) % DAY) + DAY) % DAY;
    const days = Math.max(0, Math.ceil((after - first) / DAY));
    return [first + days * DAY, first].find((ms) => ms <= length) ?? null;
  }

  /** From when to when something is, with the days when it does not end on the one it began. */
  between(from: number, to: number, step: number): string {
    const [first, last] = [from, to].map((ms) => Math.floor((ms + this.zero) / DAY));
    const several = this.axis.kind === "date" && first !== last;
    const [a, b] = [from, to].map((ms) => (several ? this.onDay(ms, step) : this.at(ms, step)));
    return `${a} to ${b}`;
  }

  /** The day without its year, and the time without digits that say nothing. */
  onDay(ms: number, step: number): string {
    return `${day.format(ms + this.zero)}, ${this.at(ms, step).replace(/\.0+$/, "")}`;
  }

  /** The same with the day, or with the unit, where it stands alone. */
  full(ms: number, step: number): string {
    const { kind, unit } = this.axis;
    if (kind === "date") return `${dayWithYear.format(ms + this.zero)}, ${this.at(ms, step)}`;
    if (kind === "row") return `Row ${this.at(ms, step)}`;
    return this.isTime ? this.at(ms, step) : [this.at(ms, step), unit].filter(Boolean).join(" ");
  }

  /** How long something is: 120 ms, 3.4 s, 12:03 min, or 14 nm. */
  length(ms: number): string {
    if (!this.isTime) {
      const value = ms / this.axis.ms!;
      const text = Number(value.toPrecision(4)).toLocaleString("en-US");
      if (this.axis.kind === "row") return `${text} ${value === 1 ? "row" : "rows"}`;
      return [text, this.axis.unit].filter(Boolean).join(" ");
    }
    if (ms < 1) return `${Number((ms * 1000).toPrecision(3))} µs`;
    if (ms < SECOND) return `${Number(ms.toPrecision(3))} ms`;
    if (ms < MINUTE) return `${(ms / SECOND).toFixed(ms < 10 * SECOND ? 2 : 1)} s`;
    if (ms < HOUR) return `${clock(ms, 0)} min`;
    return ms < 2 * DAY ? `${clock(ms, 0)} h` : `${(ms / DAY).toFixed(1)} days`;
  }
}

/** A number with about four digits that count: 0.0312, 12.41, 1,204. */
export function reading(value: number): string {
  if (!Number.isFinite(value)) return "";
  const size = Math.abs(value);
  if (size && (size < 1e-4 || size >= 1e7)) return value.toExponential(2);
  if (size >= 1000) return count(value);
  return value.toFixed(size >= 100 ? 1 : size >= 10 ? 2 : size >= 0.1 || !size ? 3 : 4);
}
