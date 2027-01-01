/**
 * What record-demo.mjs wrote down: the answers of an installation with invented work, under what was
 * asked. Dates in it move along, so the last day of that work is always today.
 */
import type { Schemas } from "@/api/client";

type Answers = Record<string, unknown>;

/** For each map, the points that the cards are at, in their order, and null for what is not on it. */
type Places = Record<string, (number | null)[]>;

/** What a project has beside its answers. */
export interface InProject {
  rows: Schemas["TaskRow"][];
  /** The same tasks in the same order as cards. */
  cards: (Schemas["MapItem"] & { task: Schemas["MapTask"] })[];
  places: Places;
  /** The classes and questions that each task has labels of. */
  classes: Record<string, string[]>;
  /** The open tasks for which each class or question was suggested. */
  suggested: Record<string, string[]>;
}
/** What a dataset has beside its answers. */
export interface InDataset {
  rows: Schemas["ItemOut"][];
  /** The items on its maps. */
  cards: Schemas["MapItem"][];
  places: Places;
}
/** What a search of a map found. */
export type Search = Pick<Schemas["MapFound"], "closeness" | "best" | "named">;

/** The cards as they are on one of the maps. */
export function cardsOn<C extends Schemas["MapItem"]>(
  { cards, places }: { cards: C[]; places: Places },
  map_id: string,
): C[] {
  return cards.map((card, i) => ({ ...card, n: places[map_id]?.[i] ?? null }));
}

const DAY = 86_400_000;
const HERE = new URL("recording/", document.baseURI).href;

const files = new Map<string, Promise<Answers>>();

/** Reads a file of the recording once. What is changed in it stays changed until the page is left. */
export function recorded(name: string): Promise<Answers> {
  const get = async (): Promise<Answers> => {
    const answer = await fetch(`${HERE}${name}.json`);
    if (!answer.ok) throw new TypeError(`${name} was not recorded`);
    return JSON.parse(moved((await answer.text()).replaceAll("recording/files/", `${HERE}files/`)));
  };
  const reading = files.get(name) ?? get();
  files.set(name, reading);
  reading.catch(() => files.delete(name));
  return reading;
}

const midnight = (moment: number): number => new Date(moment).setHours(0, 0, 0, 0);

/** Moves every date around the time of the recording by the days since then. */
function moved(text: string): string {
  const at = Date.parse(/"recorded_at":"([^"]+)"/.exec(text)![1]!);
  const now = Date.now();
  const later = Math.round((midnight(now) - midnight(at)) / DAY) * DAY;
  return text.replace(/"\d{4}-\d\d-\d\d(T[\d:.]+Z)?"/g, (quoted, time) => {
    const moment = Date.parse(quoted.slice(1, -1));
    // What stands on an invoice stays.
    if (!(Math.abs(moment - at) < 90 * DAY)) return quoted;
    if (!time) return `"${new Date(moment + later).toISOString().slice(0, 10)}"`;
    // It was recorded later in the day than it is now. Nothing has happened in the future.
    const isAhead = moment <= at && moment + later > now;
    return `"${new Date(isAhead ? now - (at - moment) : moment + later).toISOString()}"`;
  });
}

/** Parameters that say how much to send at once, or whose answer is the same without them. */
const LEFT_OUT = new Set(["limit", "offset", "org_id", "open", "stage", "version"]);
/** Parameters in which "false" is an answer that people gave. */
const SAID = new Set(["a", "b", "truth", "said"]);

/** The name under which record-demo.mjs keeps an answer. Days are counted from today. */
function keyOf(path: string, query: URLSearchParams): string {
  const today = midnight(Date.now());
  const asked = [...query].flatMap(([name, value]) => {
    if (LEFT_OUT.has(name) || !value || (value === "false" && !SAID.has(name))) return [];
    if (name !== "since" && name !== "until") return `${name}=${value}`;
    const day = Date.parse(value.length === 10 ? `${value}T00:00` : value);
    return `${name}=${Math.round((midnight(day) - today) / DAY)}`;
  });
  return asked.length ? `${path}?${asked.sort().join("&")}` : path;
}

const fileOf = (path: string): string => {
  const [, kind, id = "", what] = path.split("/");
  if (what === "report") return what;
  if (kind === "projects" || kind === "datasets") return id.length === 36 ? id : "start";
  return kind === "tasks" || kind === "items" ? `${kind}-${id.at(-1)}` : "start";
};

/** What was answered to this. undefined when nobody asked it. */
export async function answerTo(path: string, query = new URLSearchParams()): Promise<unknown> {
  const answers = await recorded(fileOf(path));
  const key = keyOf(path, query);
  if (key in answers) return answers[key];
  // Of a number that was not recorded, such as the days of a period, what comes closest.
  const numbers = /(since|until|iou|min_confidence|goal|blind_percent)=(-?[\d.]+)/g;
  const like = key.replace(numbers, "$1");
  const from = (other: string) => [...other.matchAll(numbers)].map((d) => Number(d[2]));
  const far = (other: string) =>
    from(other).reduce((sum, n, i) => sum + Math.abs(n - from(key)[i]!), 0);
  const [closest] = Object.keys(answers)
    .filter((other) => like !== key && other.replace(numbers, "$1") === like)
    .sort((a, b) => far(a) - far(b));
  return closest && within(answers[closest], query);
}

type Counts = Record<string, unknown>;

/** Leaves the days that were asked for in an answer about each day, and adds them up again. */
function within(answer: unknown, query: URLSearchParams): unknown {
  const { days, people, projects, done_by_day } = answer as Record<string, Counts[] | undefined>;
  if (!days || !query.has("since")) return answer;
  const until = query.get("until") ?? "9999";
  const isIn = days.map(({ day }) => query.get("since")! <= String(day) && String(day) <= until);
  const some = (list: unknown[]) => list.filter((_, i) => isIn[i]);
  const sum = (list: unknown) => (list as number[]).reduce((a, b) => a + b, 0);
  const cut = (one: Counts): Counts => {
    const now = { ...one };
    for (const [name, list] of Object.entries(one)) {
      if (!name.endsWith("_by_day")) continue;
      now[name] = some(list as number[]);
      now[name.replace("_by_day", "")] = sum(now[name]);
    }
    const did = (o: Counts) => Number(o.submitted) + Number(o.reviewed);
    const share = did(one) ? did(now) / did(one) : 0;
    for (const name of ["annotations", "completed", "skipped"])
      if (name in one) now[name] = Math.round(Number(one[name]) * share);
    return now;
  };
  const left = (list?: Counts[]) => list?.map(cut).filter((o) => o.submitted || o.reviewed);
  return {
    ...(answer as Counts),
    days: some(days),
    ...(done_by_day && { done_by_day: some(done_by_day) }),
    ...(people && { people: left(people) }),
    ...(projects && { projects: left(projects) }),
  };
}

export const projectOf = async (id: string) => (await recorded(id)) as Answers & InProject;
export const datasetOf = async (id: string) => (await recorded(id)) as Answers & InDataset;
