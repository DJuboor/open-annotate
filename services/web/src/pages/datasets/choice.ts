/** Which items of a list are selected: some of them, or everything that matches. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { http } from "@/api/client";
import { count } from "@/lib/format";
import { toast, toastError } from "@/ui";
import { type Items, MOST_CHOSEN } from "./data";
import type { Item, Selection } from "./words";

const NONE: ReadonlySet<string> = new Set();

export interface Choice {
  ids: ReadonlySet<string>;
  everything: boolean;
  /** How many items that is. */
  size: number;
  /** For the API. */
  selection: Selection;
  has: (id: string) => boolean;
  clear: () => void;
  all: () => void;
  pick: (index: number, item: Item, range: boolean) => void;
  frame: (spans: [number, number][], add: boolean, done: boolean) => void;
}

const tooMany = () =>
  toast(
    `At most ${count(MOST_CHOSEN)} items can be selected one by one. Filter the list and select all of it`,
    undefined,
    "bad",
  );

export function useChoice(datasetId: string, items: Items | undefined): Choice {
  const [ids, setIds] = useState(NONE);
  const [everything, setEverything] = useState(false);
  const anchor = useRef<number | null>(null);
  const before = useRef<ReadonlySet<string> | null>(null); // what was selected before the frame
  const latest = useRef({ items, ids, everything });
  latest.current = { items, ids, everything };

  const clear = useCallback(() => {
    setIds(NONE);
    setEverything(false);
    anchor.current = null;
  }, []);
  const view = items?.view;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another list starts without a selection
  useEffect(clear, [view]);

  // What was changed may no longer match. It is out of sight then, so it is let go of as well.
  const total = items?.total;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked when the list got longer or shorter
  useEffect(() => {
    const { ids } = latest.current;
    if (total === 0) return clear();
    if (!view || !ids.size) return;
    const params = { path: { dataset_id: datasetId } };
    const body = { item_ids: [...ids], filter: view.filter };
    http.POST("/datasets/{dataset_id}/items/matching", { params, body }).then(({ data }) => {
      const there = new Set(data);
      const gone = new Set(body.item_ids.filter((id) => !there.has(id)));
      if (gone.size) setIds((now) => new Set([...now].filter((id) => !gone.has(id))));
    }, toastError);
  }, [total]);

  const take = useCallback((next: Set<string>) => {
    if (next.size > MOST_CHOSEN) return void tooMany();
    setEverything(false);
    setIds(next);
  }, []);

  const all = useCallback(() => {
    const { items } = latest.current;
    if (!items) return;
    anchor.current = null;
    setIds(NONE);
    setEverything(true);
  }, []);

  const pick = useCallback(
    async (index: number, item: Item, range: boolean) => {
      const { items, ids, everything } = latest.current;
      if (!items) return;
      const from = anchor.current;
      anchor.current = index;
      try {
        if (everything) {
          if (items.total > MOST_CHOSEN) return void tooMany();
          const next = new Set(await items.idsOf(0, items.total - 1));
          next.delete(item.id);
          return take(next);
        }
        const next = new Set(ids);
        if (range && from !== null) {
          const [low, high] = [Math.min(from, index), Math.max(from, index)];
          if (high - low >= MOST_CHOSEN) return void tooMany();
          for (const id of await items.idsOf(low, high)) next.add(id);
        } else if (!next.delete(item.id)) next.add(item.id);
        take(next);
      } catch (error) {
        toastError(error);
      }
    },
    [take],
  );

  const frame = useCallback(
    async (spans: [number, number][], add: boolean, done: boolean) => {
      const { items, ids, everything } = latest.current;
      if (!items || everything) return;
      before.current ??= add ? ids : NONE;
      const next = new Set(before.current);
      if (done) {
        before.current = null;
        anchor.current = spans[0]?.[0] ?? null;
        const size = spans.reduce((sum, [from, to]) => sum + to - from + 1, 0);
        if (size > MOST_CHOSEN) return void tooMany();
        try {
          const parts = await Promise.all(spans.map(([from, to]) => items.idsOf(from, to)));
          for (const id of parts.flat()) next.add(id);
          take(next);
        } catch (error) {
          toastError(error);
        }
        return;
      }
      for (const [from, to] of spans) {
        for (let i = from; i <= to; i++) {
          const item = items.at(i);
          if (item) next.add(item.id);
        }
      }
      setIds(next);
    },
    [take],
  );

  const filter = view?.filter;
  return useMemo(
    () => ({
      ids,
      everything,
      size: everything ? (items?.total ?? 0) : ids.size,
      selection: everything ? { filter: filter ?? {} } : { item_ids: [...ids] },
      has: (id) => everything || ids.has(id),
      clear,
      all,
      pick,
      frame,
    }),
    [ids, everything, items?.total, filter, clear, all, pick, frame],
  );
}
