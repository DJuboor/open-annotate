/** What is most like an item, as pictures or lines that open it. */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { Button, Skeleton, Thumb } from "@/ui";
import { SoundLine } from "../explore/Card";
import type { Way } from "../explore/data";
import { WaySwitch } from "../explore/WaySwitch";
import { readWay, similarBy } from "../explore/ways";
import { useIndex } from "./data";
import { type Item, type ItemDetail, nameOf } from "./words";

const SHOWN = 9;
/** A recording takes a whole line, and a few of them as much room as nine pictures. */
const LINES = 5;

export const search = (datasetId: string, body: Schemas["SearchIn"]) =>
  api.queryOptions("post", "/datasets/{dataset_id}/search", {
    params: { path: { dataset_id: datasetId } },
    body,
  });
export interface SimilarItems {
  /** In which ways the dataset can be looked through. */
  ways: Way[];
  way: Way | null;
  setWay: (way: Way) => void;
  /** Undefined while they are on their way. */
  items?: Item[];
  /** Why this item cannot be compared in this way. */
  reason?: string;
}

/** The items most like one, or nothing where it cannot be compared. */
export function useSimilar(item: ItemDetail): SimilarItems | null {
  const { data: index } = useIndex(item.dataset_id);
  // At first in the way in which the map compares them.
  const inAddress = readWay(useAddress().one("alike"));
  const [asked, setWay] = useState<Way | null>(null);
  const ways = index?.ways.filter(({ indexed }) => indexed > 0).map(({ way }) => way) ?? [];
  const isPossible = item.state === "ready" && ways.length > 0;
  const wanted = ways.find((one) => one === (asked ?? inAddress)) ?? null;
  const inWay = (way: Way | null) => ({
    ...search(item.dataset_id, { item_id: item.id, way, limit: SHOWN }),
    retry: false,
    staleTime: 60_000,
  });
  const first = useQuery({ ...inWay(wanted), enabled: isPossible });
  // Nobody speaks in a recording of rain. Until somebody asks for the voice, what there is counts.
  const isOther = !asked && !!wanted && first.isError;
  const other = useQuery({ ...inWay(null), enabled: isPossible && isOther });
  const { data, error } = isOther ? other : first;
  const way = (isOther ? null : wanted) ?? data?.[0]?.way ?? null;
  if (!isPossible) return null;
  const isNone = !!error || data?.length === 0;
  if (isNone && ways.length < 2) return null;
  return {
    ways,
    way,
    setWay,
    items: data?.map((found) => found.item),
    reason: isNone ? (error?.message ?? "Nothing else can be compared with it yet") : undefined,
  };
}

/** What is over them. */
export const titleOf = ({ ways, way }: SimilarItems): string =>
  ways.length > 1 && way ? similarBy(way) : "Similar";

export function Similar({
  found: { ways, way, setWay, items, reason },
  kind,
  onOpen,
  onAll,
}: {
  found: SimilarItems;
  kind: Item["modality"];
  onOpen: (id: string) => void;
  /** Left out where they cannot be shown all together. */
  onAll?: (way: Way | null) => void;
}) {
  const isHeard = kind === "audio";
  return (
    <>
      {ways.length > 1 && (
        <WaySwitch ways={ways} way={way} kind={kind} onChange={setWay} className="mb-2.5 flex" />
      )}
      {reason ? (
        <p className="text-ink-3 text-small">{reason}.</p>
      ) : (
        <ul className={cn("grid gap-1.5", isHeard ? "-mx-1 gap-0" : "grid-cols-3")}>
          {items
            ? items.slice(0, isHeard ? LINES : SHOWN).map((item) => (
                <li key={item.id}>
                  {isHeard ? (
                    <SoundLine item={item} onOpen={() => onOpen(item.id)} />
                  ) : (
                    <button
                      type="button"
                      aria-label={`Open ${nameOf(item)}`}
                      title={nameOf(item)}
                      onClick={() => onOpen(item.id)}
                      className="block w-full rounded-sm transition-[filter] hover:brightness-95"
                    >
                      <Thumb item={item} className="aspect-4/3 w-full rounded-sm" />
                    </button>
                  )}
                </li>
              ))
            : Array.from({ length: isHeard ? LINES : SHOWN }, (_, i) => (
                <li key={i}>
                  <Skeleton className={isHeard ? "h-11 w-full" : "aspect-4/3 h-auto w-full"} />
                </li>
              ))}
        </ul>
      )}
      {onAll && !reason && (
        <Button size="sm" className="mt-3" onClick={() => onAll(way)}>
          Find similar
        </Button>
      )}
    </>
  );
}
