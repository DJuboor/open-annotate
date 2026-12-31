/** Reading the items of a dataset: any part of a list of any length. */
import {
  keepPreviousData,
  type QueryClient,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { api, http, refresh, type Schemas } from "@/api/client";
import type { Item, ItemFilter } from "./words";

const PAGE = 200;
/** The most items that can be selected one by one. */
export const MOST_CHOSEN = 10_000;
const ITEMS = "/datasets/{dataset_id}/items/query";

export function useDataset(datasetId: string, refetchInterval: number | false = false) {
  return api.useQuery(
    "get",
    "/datasets/{dataset_id}",
    { params: { path: { dataset_id: datasetId } } },
    { refetchInterval },
  );
}

export const useFacets = (datasetId: string) =>
  api.useQuery(
    "get",
    "/datasets/{dataset_id}/facets",
    { params: { path: { dataset_id: datasetId } } },
    { staleTime: 60_000 },
  );

export const useIndex = (datasetId: string) =>
  api.useQuery("get", "/datasets/{dataset_id}/index", {
    params: { path: { dataset_id: datasetId } },
  });

export const useProjects = (orgId: string) =>
  api.useQuery("get", "/orgs/{org_id}/projects", { params: { path: { org_id: orgId } } });

export async function countItems(datasetId: string, filter: ItemFilter, signal?: AbortSignal) {
  const { data } = await http.POST("/datasets/{dataset_id}/items/count", {
    params: { path: { dataset_id: datasetId } },
    body: filter,
    signal,
  });
  return data!.count;
}

/** Everything that shows items or numbers of items, after a change. */
export const refreshItems = () =>
  refresh(
    "/datasets/{dataset_id}",
    "/orgs/{org_id}/datasets",
    ITEMS,
    "/datasets/{dataset_id}/items/count",
    "/datasets/{dataset_id}/items/tags",
    "/datasets/{dataset_id}/facets",
    "/datasets/{dataset_id}/duplicates",
    "/datasets/{dataset_id}/duplicates/spare",
    "/datasets/{dataset_id}/index",
    "/datasets/{dataset_id}/map",
    "/datasets/{dataset_id}/map/layers",
    "/datasets/{dataset_id}/map/layer",
    "/datasets/{dataset_id}/map/find",
    "/items/{item_id}",
  );

export const refreshDuplicates = () =>
  refresh("/datasets/{dataset_id}/duplicates", "/datasets/{dataset_id}/duplicates/spare");

/** Shows a change of one item in the lists at once, without asking for them again. */
export function patchItem(client: QueryClient, item: Item): void {
  const patched = (items: Item[]) => items.map((i) => (i.id === item.id ? { ...i, ...item } : i));
  client.setQueriesData<Item[] | Head>({ queryKey: ["post", ITEMS, item.dataset_id] }, (old) =>
    !old ? old : Array.isArray(old) ? patched(old) : { ...old, first: patched(old.first) },
  );
}

/** What is shown: items that match a filter, in some order. */
export interface View {
  filter: ItemFilter;
  sort: string | null;
}
interface Head {
  view: View;
  total: number;
  first: Item[];
}

export interface Items {
  /** What the numbers and items belong to. The view asked for may still be loading. */
  view: View;
  total: number;
  at: (index: number) => Item | undefined;
  /** Says which items are on screen. */
  onRange: (from: number, to: number) => void;
  /** The ids of a part of the list, loaded or not. */
  idsOf: (from: number, to: number) => Promise<string[]>;
}

/**
 * The items of a view, read as they come into sight.
 *
 * @param isHeld Whether somebody goes through them one by one. Until they are done, nothing that was
 *   read is read again: an item that left the list would have them miss the one after it.
 */
export function useItems(datasetId: string, view: View, isHeld: boolean) {
  const client = useQueryClient();
  const enabled = (query: { state: { data?: unknown } }) => !isHeld || !query.state.data;
  const page = useCallback(
    (shown: View, n: number) => ({
      queryKey: ["post", ITEMS, datasetId, shown, n] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Item[]> => {
        const { data } = await http.POST(ITEMS, {
          params: { path: { dataset_id: datasetId } },
          body: { filter: shown.filter, sort: shown.sort, offset: n * PAGE, limit: PAGE },
          signal,
        });
        return data!.items;
      },
    }),
    [datasetId],
  );
  const head = useQuery({
    queryKey: ["post", ITEMS, datasetId, view, "head"],
    queryFn: async ({ signal }): Promise<Head> => {
      const [total, first] = await Promise.all([
        countItems(datasetId, view.filter, signal),
        page(view, 0).queryFn({ signal }),
      ]);
      return { view, total, first };
    },
    enabled,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false, // what somebody goes through stays as it is
    // Thumbnails and what is measured arrive a moment after a file.
    refetchInterval: (q) => (q.state.data?.first.some(isWaiting) ? 2000 : false),
  });

  const [settled, onRange] = useSettled();
  const shown = head.data;
  const wanted = useMemo(() => {
    if (!shown) return [];
    const last = Math.min(settled[1], shown.total - 1);
    const pages: number[] = [];
    for (let n = Math.max(1, Math.floor(settled[0] / PAGE)); n * PAGE <= last; n++) pages.push(n);
    return pages;
  }, [shown, settled]);
  const pages = useQueries({
    queries: wanted.map((n) => ({
      ...page(shown!.view, n),
      enabled,
      refetchOnWindowFocus: false,
      refetchInterval: (q: { state: { data?: Item[] } }) =>
        q.state.data?.some(isWaiting) ? 2000 : (false as const),
    })),
    combine: useCallback(
      (all: { data?: Item[] }[]) => new Map(wanted.map((n, i) => [n, all[i]?.data])),
      [wanted],
    ),
  });

  const items = useMemo<Items | undefined>(() => {
    if (!shown) return undefined;
    const at = (i: number) =>
      i < PAGE ? shown.first[i] : pages.get(Math.floor(i / PAGE))?.[i % PAGE];
    return {
      view: shown.view,
      total: shown.total,
      at,
      onRange,
      async idsOf(from, to) {
        const ids: string[] = [];
        for (let n = Math.floor(from / PAGE); n * PAGE <= to; n++) {
          const part = n === 0 ? shown.first : await client.fetchQuery(page(shown.view, n));
          ids.push(...part.slice(Math.max(from - n * PAGE, 0), to - n * PAGE + 1).map((i) => i.id));
        }
        return ids;
      },
    };
  }, [shown, pages, onRange, client, page]);
  return { items, error: head.error, retry: head.refetch, isStale: head.isPlaceholderData };
}

const isWaiting = (item: Item) => item.state === "processing";

/** Items that fly past while somebody drags the scrollbar are not worth asking for. */
function useSettled() {
  const [settled, setSettled] = useState<readonly [number, number]>([0, 0]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onRange = useCallback((from: number, to: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSettled([from, to]), 60);
  }, []);
  return [settled, onRange] as const;
}

export type Job = Schemas["JobOut"];
