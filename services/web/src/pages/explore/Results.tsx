/** What a search found: the items that fit best, and how many of them to take. */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useAddress } from "@/lib/address";
import { count } from "@/lib/format";
import { Button, Slider, Thumb } from "@/ui";
import { search as searchFor } from "../datasets/Similar";
import { nameOf } from "../datasets/words";
import { SoundLine } from "./Card";
import { type ItemFilter, useKnown, type Way } from "./data";
import { OnlyWith } from "./FindInput";
import { PanelHead, useMoreRoom } from "./Panel";
import { Photos } from "./Photos";
import { exampleOf } from "./PhotosView";
import { amountsTo, firstOf } from "./slices";
import type { MapState } from "./state";
import { comparedOn, foundBy, similarBy } from "./ways";

const FIRST = 24;
const SHOWN = 60;
/** A recording takes a line of its own. */
const LINES = 8;

export function Results({
  map,
  hasText,
}: {
  map: MapState & { search: NonNullable<MapState["search"]> };
  /** Whether some of the items can be found by words in them. */
  hasText: boolean;
}) {
  const { search, points, items, setBright, setArea } = map;
  const { order, words, like } = search;
  const { scope, status, alike } = map;
  const isHeard = scope.modality === "audio";
  const compared = alike.ways.length > 1 ? comparedOn(status.way, alike.ways) : null;
  const how =
    compared && (words ? foundBy(compared, scope.modality) : similarBy(status.way ?? compared));
  useKnown(items);
  const [take, setTake] = useState(FIRST);
  const grow = useMoreRoom();
  // biome-ignore lint/correctness/useExhaustiveDependencies: another search starts anew
  useEffect(() => {
    setTake(FIRST);
    grow();
    return () => setBright(null);
  }, [words, like, setBright, grow]);
  const most = Math.min(take, order.length);
  const best = useMemo(() => [...order.subarray(0, SHOWN)], [order]);
  useEffect(() => items.need(best), [items, best]);

  // The same slider chooses 5 of a hundred and 50,000 of a million, few finely and many coarsely.
  const amounts = useMemo(() => amountsTo(order.length), [order.length]);
  const change = (at: number) => {
    const n = amounts[at]!;
    setTake(n);
    setBright(firstOf(points.count, order, n));
  };
  return (
    <>
      <PanelHead
        title={words ? `Like “${words}”` : `Like ${exampleOf(map) ?? "this one"}`}
        onClose={map.endSearch}
      />
      {how && <p className="-mt-1 px-4 pb-2 text-ink-3 text-small">{how}</p>}
      {words && hasText && <OnlyWith words={words} className="mx-4 mb-3 self-start text-small" />}
      {order.length ? (
        <div className="px-4 pb-4">
          <Photos
            items={items}
            points={best.slice(0, Math.min(most, isHeard ? LINES : SHOWN))}
            onOpen={map.setOpen}
          />
          <div className="sticky bottom-0 z-2 -mx-4 mt-3 bg-raised px-4 pt-1">
            <Slider
              aria-label="How many of the best"
              min={0}
              max={amounts.length - 1}
              value={amounts.findIndex((n) => n >= most)}
              onChange={change}
            />
            <Button
              className="mt-1.5 mb-1 w-full"
              onClick={() => setArea(firstOf(points.count, order, most))}
            >
              Choose the best {count(most)}
            </Button>
          </div>
        </div>
      ) : (
        <p className="px-4 pb-5 text-ink-2 text-small">
          Nothing to compare. No item on this map matches the filters.
        </p>
      )}
      {words && compared && scope.kind === "dataset" && (
        <InOtherWays map={map} words={words} compared={compared} />
      )}
    </>
  );
}

/** So many of each way, and so many that are asked for to have some of each. */
const SOME = { each: 3, asked: 60 };

/**
 * What the same words find in other ways. Nobody says anything in the recording of a dog that
 * barks, so it is not on the map of words, and only how it sounds finds it.
 */
function InOtherWays({
  map: { scope, alike, filter },
  words,
  compared,
}: {
  map: MapState;
  words: string;
  /** The way in which the map has looked already. */
  compared: Way;
}) {
  const { openPanel } = useAddress();
  const body = { text: words, filter: filter as ItemFilter, limit: SOME.asked };
  const { data } = useQuery({
    ...searchFor(scope.id, body),
    staleTime: 60_000,
    retry: false,
  });
  return alike.ways
    .filter((way) => way !== compared)
    .map((way) => {
      const hits = data?.filter((hit) => hit.way === way).slice(0, SOME.each);
      if (!hits?.length) return null;
      return (
        <section key={way} className="border-t px-4 py-3">
          <h3 className="mb-1.5 flex items-center justify-between gap-2 text-small">
            <span className="font-[560]">{foundBy(way, scope.modality)}</span>
            <Button size="xs" variant="ghost" onClick={() => alike.choose(way)}>
              Show on the map
            </Button>
          </h3>
          <ul className="grid grid-cols-3 gap-1">
            {hits.map(({ item }) =>
              item.modality === "audio" ? (
                <li key={item.id} className="-mx-1 col-span-full">
                  <SoundLine item={item} onOpen={() => openPanel({ item: item.id })} />
                </li>
              ) : (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-label={nameOf(item)}
                    title={nameOf(item)}
                    onClick={() => openPanel({ item: item.id })}
                    className="block w-full rounded-sm"
                  >
                    <Thumb item={item} className="aspect-square w-full rounded-sm" />
                  </button>
                </li>
              ),
            )}
          </ul>
        </section>
      );
    });
}
