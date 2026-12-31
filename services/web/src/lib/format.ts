/** Numbers, times and sizes the way people read them. Every screen uses these. */

const { language, region } = new Intl.Locale(navigator.language).maximize();
/**
 * How to write days and times. The app is in English, so the names of months are too, whatever the
 * language of the browser. Their order and the clock are those of the region.
 */
export const LOCALE = language === "en" ? navigator.language : `en-${region ?? "US"}`;

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const day = { month: "short", day: "numeric" } as const;
const time = { hour: "numeric", minute: "2-digit" } as const;
const near = new Intl.DateTimeFormat(LOCALE, day);
const far = new Intl.DateTimeFormat(LOCALE, { ...day, year: "numeric" });
const nearMoment = new Intl.DateTimeFormat(LOCALE, { ...day, ...time });
const farMoment = new Intl.DateTimeFormat(LOCALE, { ...day, year: "numeric", ...time });
const ofDay = new Intl.DateTimeFormat(LOCALE, time);
const relative = new Intl.RelativeTimeFormat("en-US", { numeric: "auto", style: "short" });

/** 1234567 → 1,234,567 */
export const count = (n: number): string => whole.format(n);

/** 1234567 → 1.2M, for places without room for the exact number. */
export const compact = (n: number): string => (n < 10_000 ? whole.format(n) : short.format(n));

/** 1, "label" → 1 label; 5, "class", "classes" → 5 classes */
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${count(n)} ${n === 1 ? one : many}`;

/** What a button does it to: 1 → this one; 5 → these 5 */
export const these = (n: number): string => (n === 1 ? "this one" : `these ${count(n)}`);

/** ["a", "b", "c"] → a, b and c */
export const listed = (names: string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** 0.934 → 93%; nothing measured → an en dash. Never rounds up to 100% or down to 0%. */
export function percent(share: number | null | undefined, digits = 0): string {
  if (share == null || Number.isNaN(share)) return "–";
  const factor = 10 ** digits;
  let value = Math.round(share * 100 * factor) / factor;
  if (share < 1 && value >= 100) value = 100 - 1 / factor;
  if (share > 0 && value <= 0) value = 1 / factor;
  return `${value.toFixed(digits)}%`;
}

/** 5_040_000 → 1 h 24 min */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 100) return `${count(hours)} h`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** 83_400 → 1:23.4, a position in audio or video. */
export function clock(ms: number, digits = 1): string {
  const total = Math.max(0, ms) / 1000;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const scale = 10 ** digits;
  const seconds = (Math.floor((total % 60) * scale) / scale)
    .toFixed(digits)
    .padStart(digits ? 3 + digits : 2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** 3_400_000 → 3.4 MB */
export function bytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ["kB", "MB", "GB", "TB", "PB"];
  let value = n;
  let unit = -1;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** "Mar 4", with the year when it is not this one. */
export const date = (value: string | Date): string =>
  (isThisYear(value) ? near : far).format(new Date(value));
export const dateTime = (value: string | Date): string =>
  (isThisYear(value) ? nearMoment : farMoment).format(new Date(value));
/** "2:43 AM", for what happens in the next hours. */
export const timeOfDay = (value: string | Date): string => ofDay.format(new Date(value));
/** "Dec 21 to 27", with the month and the year of each where they differ. */
export const dateRange = (from: string, to: string): string =>
  (isThisYear(from) && isThisYear(to) ? near : far)
    .formatRange(new Date(from), new Date(to))
    .replace(/\s*–\s*/, " to ");
const isThisYear = (value: string | Date) =>
  new Date(value).getFullYear() === new Date().getFullYear();

/** "5 min. ago", "yesterday"; older than a month → the date. */
export function ago(value: string | Date, now = Date.now()): string {
  const seconds = (new Date(value).getTime() - now) / 1000;
  const size = Math.abs(seconds);
  if (size < 45) return "just now";
  if (size < 3600) return relative.format(Math.round(seconds / 60), "minute");
  if (size < 86_400) return relative.format(Math.round(seconds / 3600), "hour");
  if (size < 30 * 86_400) return relative.format(Math.round(seconds / 86_400), "day");
  return date(value);
}

/** "Ada Lovelace" → Ada, and "Rater 61" stays, because there are more of them. */
export const firstName = (name: string): string =>
  /\d$/.test(name) ? name : name.trim().split(/\s+/)[0]!;

/** "Ada Lovelace" → AL, and "Rater 61" → 61 */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const last = words.at(-1)!;
  if (words.length > 1 && /^\d{1,3}$/.test(last)) return last;
  const letters = words.length > 1 ? [words[0], words.at(-1)] : [words[0]];
  return letters.map((w) => [...(w ?? "")][0]?.toUpperCase() ?? "").join("") || "?";
}
