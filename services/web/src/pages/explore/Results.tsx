/** What a search found: the items that fit best, and how many of them to take. */
import { useEffect, useMemo, useState } from "react";
import { count } from "@/lib/format";
import { Button, Slider } from "@/ui";
import { useKnown } from "./data";
import { OnlyWith } from "./FindInput";
import { PanelHead, useMoreRoom } from "./Panel";
import { Photos } from "./Photos";
import { exampleOf } from "./PhotosView";
import { amountsTo, firstOf } from "./slices";
import type { MapState } from "./state";

const FIRST = 24;
const SHOWN = 60;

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
      {words && hasText && <OnlyWith words={words} className="mx-4 mb-3 self-start text-small" />}
      {order.length ? (
        <div className="px-4 pb-4">
          <Photos items={items} points={best.slice(0, most)} onOpen={map.setOpen} />
          <div className="sticky bottom-0 -mx-4 mt-3 bg-raised px-4 pt-1">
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
    </>
  );
}
