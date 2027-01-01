/**
 * Moves the border of an area as the server does, see areas.py: a flat border between what is in
 * it and all else, by ridge regression. There are no vectors here, so what an item is like is told
 * by how close it is to each of the others, which was recorded.
 */
import type { Schemas } from "@/api/client";
import { bitsOf, fromBase64, has, toBase64 } from "@/map/bits";
import { schemaOf } from "./decided";
import { cardsOn, projectOf, recorded, type Search } from "./recording";
import { on, Refused } from "./server";

const CARDS = 12;
const NEAR = 15; // closest points, which an area can grow to
const NEEDED = 5; // labels or random cards, before they say anything
const SMOOTH = 0.00003;
const CLEARLY = 0.4; // how far on the other side something has to be to change sides

type Row = Float64Array;
interface Example {
  row: Row;
  side: number;
  weight: number;
}
type Look = { row: Row; near: number[] };

const dot = (a: Row, b: Row) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
};
const add = (a: Row, b: Row, times: number) => {
  for (let i = 0; i < a.length; i++) a[i]! += b[i]! * times;
};

const looks = new Map<string, Promise<Look>>();
/** What an item is like on a map, and what is closest to it. */
function lookOf(id: string, map_id: string, n: number): Promise<Look> {
  const key = `like ${id} ${map_id}`;
  const read = async () => {
    const { closeness } = (await recorded(`items-${id.at(-1)}`))[key] as Search;
    const close = fromBase64(closeness!);
    const row = Float64Array.from(close, (c) => (c / 255) ** 2);
    const size = Math.sqrt(dot(row, row));
    const near = [...close.keys()].filter((other) => other !== n);
    near.sort((a, b) => close[b]! - close[a]!);
    return { row: row.map((v) => v / size), near: near.slice(0, NEAR) };
  };
  const look = looks.get(key) ?? read();
  looks.set(key, look);
  return look;
}

/** The border between two sides, found with conjugate gradients. Above 0 is the side of the area. */
function borderOf(examples: Example[]): (row: Row) => number {
  const all = examples.reduce((sum, e) => sum + e.weight, 0);
  const middle = new Float64Array(examples[0]!.row.length);
  for (const { row, weight } of examples) add(middle, row, weight / all);
  const side = examples.reduce((sum, e) => sum + (e.weight / all) * e.side, 0);
  /** Adds up all rows, seen from their middle, each as often as this says. */
  const sumOf = (times: (e: Example) => number) => {
    const sum = new Float64Array(middle.length);
    let total = 0;
    for (const e of examples) {
      const n = (e.weight / all) * times(e);
      add(sum, e.row, n);
      total += n;
    }
    add(sum, middle, -total);
    return sum;
  };
  const weights = new Float64Array(middle.length);
  const left = sumOf((e) => e.side - side);
  const way = left.slice();
  for (let i = 0, size = dot(left, left); size > 1e-9 && i < 200; i++) {
    const off = dot(middle, way);
    const moved = sumOf((e) => dot(e.row, way) - off);
    add(moved, way, SMOOTH);
    const step = size / dot(way, moved);
    add(weights, way, step);
    add(left, moved, -step);
    const next = dot(left, left);
    way.forEach((value, k) => {
      way[k] = left[k]! + (next / size) * value;
    });
    size = next;
  }
  const more = side - dot(middle, weights);
  return (row) => dot(row, weights) + more;
}

/** How right an area is, with an interval of 95 %. */
function estimate(right: number, checked: number): Schemas["Refined"]["estimate"] {
  const [share, z] = [right / checked, 1.96 ** 2 / checked];
  const margin = Math.sqrt(z * share * (1 - share) + z ** 2 / 4);
  const end = (by: number) => Math.min(Math.max((share + z / 2 + by) / (1 + z), 0), 1);
  return { checked, right, low: end(-margin), high: end(margin) };
}

/** What is in and around the area, and what is known of it. */
async function itemsOf(project: string, { points, fits = [], misses = [] }: Schemas["RefineIn"]) {
  const [inProject, { questions = [] }] = await Promise.all([
    projectOf(project),
    schemaOf(project),
  ]);
  const asked = questions.find(
    (q) => (q.scope ?? "item") === "item" && ["select", "boolean"].includes(q.type),
  );
  const bits = fromBase64(points.bits);
  const all = cardsOn(inProject, points.map_id).map(async ({ id, n, task }, i) => {
    const { is_gold, state, people } = inProject.rows[i]!;
    if (n === null || is_gold) return [];
    const { row, near } = await lookOf(id, points.map_id, n);
    const final = task.said.find((s) => s.is_final && s.question_id === asked?.id);
    return {
      ...{ n, row, inside: has(bits, n), touches: near.some((other) => has(bits, other)) },
      isOpen: state === "todo" && !people.length,
      answer: state === "done" && final ? String(final.value) : null,
      said: fits.includes(n) ? 1 : misses.includes(n) ? -1 : 0,
    };
  });
  return (await Promise.all(all)).flat();
}
type Item = Awaited<ReturnType<typeof itemsOf>>[number];

/** Which side each item speaks for, and how much it counts. */
function examplesOf(items: Item[]): (Example & Item)[] {
  // An area is about the answer that most of its labeled items have, if there is one.
  const answers = items.flatMap((i) => (i.inside && i.answer) || []);
  const about =
    answers.length >= NEEDED &&
    answers.find((a) => 2 * answers.filter((b) => a === b).length > answers.length);
  const kinds = items.map(({ said, answer, inside, touches }) => {
    if (said) return { side: said, most: Number.POSITIVE_INFINITY, each: 0.05 };
    if (about && answer) return { side: answer === about ? 1 : -1, most: 300, each: 0.02 };
    return { side: inside ? 1 : -1, most: 1, each: 1, touches };
  });
  const count = new Map<string, number>();
  const nameOf = (kind: object) => JSON.stringify(kind);
  for (const kind of kinds) count.set(nameOf(kind), (count.get(nameOf(kind)) ?? 0) + 1);
  return items.map((item, i) => {
    const { side, most, each } = kinds[i]!;
    return { ...item, side, weight: each * Math.min(1, most / count.get(nameOf(kinds[i]!))!) };
  });
}

on("post", "/projects/{project_id}/areas/refine", async ({ ids: [project], body }) => {
  const { fits = [], misses = [], at_random = [] } = body;
  const items = examplesOf(await itemsOf(project!, body));
  if (!items.some((i) => i.inside || i.said > 0))
    throw new Refused(422, "no_items", "No item of this project is in this area. Draw it again");
  const doubt = CLEARLY / (1 + (fits.length + misses.length) / CARDS);
  const score = borderOf(items);
  const reach = items
    .filter((i) => i.inside || i.touches || i.said > 0)
    .map((i) => ({ ...i, over: score(i.row) + (i.inside ? doubt : -doubt) }));
  const area = reach.filter((i) => i.said > 0 || (!i.said && i.over > 0));

  // Two cards close to the border, then a random one from inside, and so on.
  const free = reach.filter((i) => !i.said && (i.isOpen || !area.some((a) => a.isOpen)));
  const close = free.toSorted((a, b) => Math.abs(a.over) - Math.abs(b.over)).map((i) => i.n);
  const drawn = area.filter((i) => free.includes(i)).map((i) => [Math.random(), i.n] as const);
  const random = drawn.sort(([a], [b]) => a - b).map(([, n]) => n);
  const ask: Schemas["CardOut"][] = [];
  for (let turn = 0; turn < CARDS; turn++) {
    const isRandom = turn % 3 === 2;
    const n = (isRandom ? random : close).find((n) => !ask.some((card) => card.n === n));
    if (n !== undefined) ask.push({ n, at_random: isRandom });
  }

  // A random card counts when it would be in the area without what was said about them.
  const drew = items.filter((i) => at_random.includes(i.n));
  const alone = drew.length >= NEEDED ? borderOf(items.filter((i) => !drew.includes(i))) : score;
  const checked = drew.filter((i) => alone(i.row) > -doubt);
  const right = checked.filter((i) => i.said > 0).length;
  const stayed = area.filter((i) => i.inside).length;
  const bits = bitsOf(
    items[0]!.row.length,
    area.map((i) => i.n),
  );
  return {
    ...{ bits: toBase64(bits), count: area.length, added: area.length - stayed, ask },
    removed: items.filter((i) => i.inside).length - stayed,
    estimate: checked.length >= NEEDED ? estimate(right, checked.length) : null,
  };
});
