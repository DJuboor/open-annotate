/** The map of a dataset or project: the items at its points, and what a search finds there. */
import type { Schemas } from "@/api/client";
import { bitsOf, fromBase64, toBase64 } from "@/map/bits";
import { toast } from "@/ui";
import { itemsWith, tasksWith } from "./filters";
import { answerTo, cardsOn, datasetOf, projectOf, recorded, type Search } from "./recording";
import { on } from "./server";

type Way = Schemas["Way"];
type Card = Schemas["MapItem"];
const BEST = 100;

const get = async <T>(path: string) => (await answerTo(path)) as T;

const at = (cards: Card[], points: number[]): Card[] => {
  const known = new Map(cards.map((card) => [card.n, card]));
  return points.flatMap((n) => known.get(n) ?? []);
};

on("post", "/datasets/{dataset_id}/map/items", async ({ ids: [id], body }) =>
  at(cardsOn(await datasetOf(id!), body.map_id), body.points),
);
on("post", "/projects/{project_id}/map/items", async ({ ids: [id], body }) =>
  at(cardsOn(await projectOf(id!), body.map_id), body.points),
);

/**
 * Of every dataset the map that opens first was recorded, and where its items are on that one. The
 * others need a server, so the demo does not offer them.
 */
const onlyFirst = <T extends { ways: { way: Way }[] }>(status: T, way: Way | null): T => ({
  ...status,
  ways: status.ways.filter((one) => one.way === way),
});
const mapOf = (id: string) => get<Schemas["DatasetMapStatus"]>(`/datasets/${id}/map`);

on("get", "/datasets/{dataset_id}/map", async ({ ids: [id] }) => {
  const status = await mapOf(id!);
  return onlyFirst(status, status.way);
});
on("get", "/projects/{project_id}/maps", async ({ ids: [id] }) => {
  const all = await get<Schemas["MapStatus"][]>(`/projects/${id}/maps`);
  return all.map((status) => onlyFirst(status, status.way));
});
on("get", "/datasets/{dataset_id}/index", async ({ ids: [id] }) => {
  const index = await get<Schemas["IndexState"]>(`/datasets/${id}/index`);
  return onlyFirst(index, (await mapOf(id!)).way);
});

/** Words in the one form that the recording has them in: "Tennis courts" is "tennis court". */
const plain = (words: string): string[] =>
  words
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word && !["a", "an", "the", "of", "in", "on", "with", "and"].includes(word))
    .map((word) => (word.length > 3 ? word.replace(/(ss)$|s$/, "$1") : word));

/** What a search for these words found when it was recorded, or for the words in it that were. */
async function searchFor(mapId: string, words: string): Promise<Search | undefined> {
  const found = (await recorded(`words-${mapId}`)) as Record<string, Search>;
  const wanted = plain(words).join(" ");
  const same = Object.keys(found).find((known) => plain(known).join(" ") === wanted);
  if (same) return found[same];
  const parts = Object.keys(found).filter((known) => {
    const [first, ...more] = plain(known);
    return !more.length && plain(words).includes(first!);
  });
  if (!parts.length) return undefined;
  if (found[parts[0]!]!.closeness === null) return found[parts[0]!]; // nothing describes a curve
  const all = parts.map((part) => fromBase64(found[part]!.closeness!));
  const closeness = all[0]!.map((_, n) => all.reduce((sum, one) => sum + one[n]!, 0) / all.length);
  return { closeness: toBase64(closeness), best: [], named: 0 };
}

/** Puts together what matches a filter and how well each fits, as the server does. */
async function found(
  { map_id, q, like }: Pick<Schemas["TasksFind"], "map_id" | "q" | "like">,
  cards: Card[],
  matching: Card[] | null,
): Promise<Schemas["MapFound"]> {
  const { count } = (await answerTo(`/dataset-maps/${map_id}/points`, new URLSearchParams())) as {
    count: number;
  };
  const points = (some: Card[]) => some.flatMap((card) => card.n ?? []);
  const among = points(matching ?? cards);
  const bits = matching && toBase64(bitsOf(count, among));
  if (!q && !like) return { count: among.length, bits, closeness: null, best: [], named: 0 };
  const search = like
    ? ((await recorded(`items-${like.at(-1)}`))[`like ${like} ${map_id}`] as Search | undefined)
    : await searchFor(map_id, q!);
  const named = q ? cards.filter((c) => c.key.toLowerCase().includes(q.toLowerCase())) : [];
  if (!search && !named.length) {
    toast("Without a server, this demo knows only some words, such as boats, trees or runway");
    return { count: among.length, bits, closeness: null, best: [], named: 0 };
  }
  if (search?.closeness === null && !named.length)
    return { count: among.length, bits, closeness: null, best: [], named: 0 };
  const closeness = search?.closeness ? fromBase64(search.closeness) : new Uint8Array(count);
  for (const n of points(named)) closeness[n] = 255;
  const isAmong = new Set(among);
  // Several can be equally close. Those that were best when it was recorded come first.
  const place = new Map(search?.best.map((n, i) => [n, i]));
  const best = among
    .sort(
      (a, b) => closeness[b]! - closeness[a]! || (place.get(a) ?? BEST) - (place.get(b) ?? BEST),
    )
    .slice(0, BEST);
  return {
    count: among.length,
    bits,
    closeness: toBase64(closeness),
    best,
    named: points(named).filter((n) => isAmong.has(n)).length,
  };
}

on("post", "/datasets/{dataset_id}/map/find", async ({ ids: [id], body }) => {
  const cards = cardsOn(await datasetOf(id!), body.map_id);
  if (!body.filter) return found(body, cards, null);
  const matching = new Set((await itemsWith(id!, body.filter)).map((i) => i.id));
  return found(
    body,
    cards,
    cards.filter((card) => matching.has(card.id)),
  );
});

on("post", "/projects/{project_id}/map/find", async ({ ids: [id], body }) => {
  const cards = cardsOn(await projectOf(id!), body.map_id);
  if (!body.filter) return found(body, cards, null);
  const matching = new Set((await tasksWith(id!, body.filter)).map((t) => t.card.id));
  return found(
    body,
    cards,
    cards.filter((card) => matching.has(card.id)),
  );
});
