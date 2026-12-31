/** What looks or reads most like an item, as pictures that open it. */
import { api } from "@/api/client";
import { Button, Skeleton, Thumb } from "@/ui";
import { useIndex } from "./data";
import { type Item, type ItemDetail, nameOf } from "./words";

const SHOWN = 9;

/** The items most like one, once they are there, or nothing where it cannot be compared. */
export function useSimilar(item: ItemDetail): { items?: Item[] } | null {
  const { data: index } = useIndex(item.dataset_id);
  const isPossible = item.state === "ready" && !!index?.model && index.indexed > 0;
  const { data, error } = api.useQuery(
    "post",
    "/datasets/{dataset_id}/search",
    {
      params: { path: { dataset_id: item.dataset_id } },
      body: { item_id: item.id, limit: SHOWN },
    },
    { enabled: isPossible, retry: false, staleTime: 60_000 },
  );
  if (!isPossible || error || data?.length === 0) return null;
  return { items: data?.map((found) => found.item) };
}

export function Similar({
  items,
  onOpen,
  onAll,
}: {
  items?: Item[];
  onOpen: (id: string) => void;
  /** Left out where they cannot be shown all together. */
  onAll?: () => void;
}) {
  return (
    <>
      <ul className="grid grid-cols-3 gap-1.5">
        {items
          ? items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  aria-label={`Open ${nameOf(item)}`}
                  title={nameOf(item)}
                  onClick={() => onOpen(item.id)}
                  className="block w-full rounded-sm transition-[filter] hover:brightness-95"
                >
                  <Thumb item={item} className="aspect-4/3 w-full rounded-sm" />
                </button>
              </li>
            ))
          : Array.from({ length: SHOWN }, (_, i) => (
              <li key={i}>
                <Skeleton className="aspect-4/3 h-auto w-full" />
              </li>
            ))}
      </ul>
      {onAll && (
        <Button size="sm" className="mt-3" onClick={onAll}>
          Find similar
        </Button>
      )}
    </>
  );
}
