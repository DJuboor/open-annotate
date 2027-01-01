/** All items of a dataset one after the other, also those that are not on its map or never will be. */
import { useQuery } from "@tanstack/react-query";
import { CircleAlert, Columns3, Download, Images, SearchX } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { NO_WORKER, useNoWorker } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import {
  Button,
  Empty,
  IconButton,
  LoadError,
  Menu,
  messageOf,
  Notice,
  SearchInput,
  Select,
  SelectionBar,
  Skeleton,
  Spinner,
  TextButton,
  Waiting,
} from "@/ui";
import type { Way } from "../explore/data";
import { Frame } from "../explore/Frame";
import { matching, usePhotoSize } from "../explore/PhotosView";
import { Actions } from "./Actions";
import { saveList } from "./changes";
import { useChoice } from "./choice";
import { Details } from "./Details";
import { countItems, refreshItems, useFacets, useItems, type View } from "./data";
import { useFilters } from "./Filters";
import { fieldsOf, useShownFields } from "./fields";
import { NO_FILTER, readFilter } from "./filter";
import { Grid } from "./Grid";
import { useWords } from "./useWords";
import {
  type Dataset,
  hasText,
  type Item,
  itemsOf,
  mainKind,
  nounOf,
  searchIn,
  signalOf,
} from "./words";

export function Browser({
  dataset,
  layout,
  switcher,
  note,
  ways,
  onSimilar,
}: {
  dataset: Dataset;
  layout: "photos" | "list";
  switcher: ReactNode;
  /** News about the map, above the items. */
  note?: ReactNode;
  /** Chooses what makes items alike, where the map of one way is not there yet. */
  ways?: ReactNode;
  /** Shows what is like an item. Left out where nothing can be compared. */
  onSimilar?: (itemId: string, way: Way | null) => void;
}) {
  const address = useAddress();
  const { one, set, openPanel } = address;
  const canWrite = useCan("data.write");
  const facets = useFacets(dataset.id).data;
  const isList = layout === "list";
  const kind = mainKind(dataset);
  const { size, slider, onWidth } = usePhotoSize(kind);

  const [words, setWords] = useWords(one("q") ?? "", (q) => set({ q }));
  const view = useMemo<View>(
    () => ({ filter: readFilter(address), sort: one("sort") }),
    [address, one],
  );
  const openId = one("item");
  const found = useItems(dataset.id, view, !!openId);
  const { items } = found;
  const choice = useChoice(dataset.id, items);
  const filters = useFilters(dataset, facets);
  const isFiltered = Object.keys(view.filter).length > 0;

  // The one that the keys are at. When others left the list, it is at another place.
  const [last, setLast] = useState<{ index: number; id?: string } | null>(null);
  const active = last && items ? indexOf(items.at, items.total, last.id, last.index) : null;
  const setActive = useCallback(
    (index: number) => setLast({ index, id: items?.at(index)?.id }),
    [items],
  );
  const [columns, setColumns] = useState(1);
  const open = useCallback(
    (index: number, item: Item) => {
      setActive(index);
      openPanel({ item: item.id });
    },
    [openPanel, setActive],
  );
  const step = useCallback(
    (by: number) => {
      if (!items?.total) return;
      const known = openId ? indexOf(items.at, items.total, openId, active) : active;
      const next = known === null ? 0 : Math.min(Math.max(known + by, 0), items.total - 1);
      setActive(next);
      const item = items.at(next);
      if (openId && item) set({ item: item.id });
    },
    [items, openId, active, set, setActive],
  );
  const highlighted = openId ?? (active === null ? null : (items?.at(active)?.id ?? null));
  const at = openId && items ? indexOf(items.at, items.total, openId, active) : null;

  const search = () => document.getElementById("find-items")?.focus();
  const run = (by: number) => ({ repeat: true, run: () => step(by) });
  useShortcuts([
    { keys: "/", label: "Search", group: "Items", run: search },
    { keys: "arrowright", label: "Next item", group: "Items", ...run(1) },
    { keys: "arrowleft", label: "Previous item", group: "Items", ...run(-1) },
    { keys: "arrowdown", ...run(columns) },
    { keys: "arrowup", ...run(-columns) },
    {
      keys: "enter",
      label: "Show details",
      group: "Items",
      when: (e) => active !== null && !(e.target as Element).closest("button, a"),
      run: () => {
        const item = active === null ? undefined : items?.at(active);
        if (item) open(active!, item);
      },
    },
    ...(canWrite
      ? [
          {
            keys: "x",
            label: "Select or leave out",
            group: "Items",
            when: () => active !== null,
            run: () => {
              const item = active === null ? undefined : items?.at(active);
              if (item) choice.pick(active!, item, false);
            },
          },
          { keys: "mod+a", label: "Select all", group: "Items", run: choice.all },
        ]
      : []),
  ]);

  const [shownFields, toggleField] = useShownFields(dataset.id, facets);
  const available = useMemo(() => fieldsOf(facets), [facets]);
  const sorted = view.sort?.replace(/^-/, "");
  const fields = useMemo(() => {
    // A column in which none of the first rows says anything is left out.
    const first = Array.from({ length: Math.min(items?.total ?? 0, 100) }, (_, i) => items?.at(i));
    const known = first.filter((item) => !!item);
    return available.filter(
      (f) =>
        (!known.length || known.some((item) => f.cell(item))) &&
        (shownFields.includes(f.id) ||
          [`signal:${sorted}`, sorted?.replace("metadata:", "meta:")].includes(f.id)),
    );
  }, [available, shownFields, sorted, items]);

  if (found.error && !items) return <LoadError error={found.error} retry={found.retry} />;
  return (
    <Frame
      filters={filters}
      buttons={switcher}
      search={
        <SearchInput
          id="find-items"
          value={words}
          onChange={setWords}
          size="md"
          placeholder={searchIn(hasText(dataset))}
          className="max-sm:basis-full sm:w-80"
        />
      }
    >
      {note}
      <News dataset={dataset} shown={isFiltered ? null : (items?.total ?? null)} />
      {found.error && (
        <Notice tone="bad" className="mb-1">
          {messageOf(found.error)}
        </Notice>
      )}
      <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1 pb-2 text-small">
        <p className="num flex min-w-0 gap-3 text-ink-2" aria-live="polite">
          {items &&
            (found.isStale
              ? "Looking"
              : isFiltered
                ? matching(nounOf(dataset, items.total), items.total)
                : nounOf(dataset, items.total))}
          {canWrite && items && isFiltered && !found.isStale && !choice.size && items.total > 0 && (
            <TextButton onClick={choice.all}>Select all {count(items.total)}</TextButton>
          )}
        </p>
        <span className="flex-1" />
        {isList && !!items?.total && (
          <IconButton
            size="sm"
            icon={Download}
            label="Save the list as CSV"
            onClick={() => void saveList(dataset, { filter: view.filter }, items.total)}
          />
        )}
        {isList ? (
          <Menu
            trigger={
              <Button size="sm" variant="ghost" icon={Columns3}>
                <span className="max-sm:sr-only">Columns</span>
              </Button>
            }
            items={available.map((f) => ({
              label: f.header,
              checked: shownFields.includes(f.id),
              onSelect: () => toggleField(f.id),
            }))}
          />
        ) : (
          slider
        )}
        {ways}
        <Select
          aria-label="Order"
          size="sm"
          className="w-44 max-sm:w-36"
          value={one("sort") ?? "newest"}
          onChange={(sort) => set({ sort: sort === "newest" ? null : sort })}
          options={[
            { value: "newest", label: "Newest first" },
            { value: "oldest", label: "Oldest first" },
            { value: "name", label: "Name, A to Z" },
            { value: "-name", label: "Name, Z to A" },
            ...[
              ...(facets?.signals ?? []).map(({ name }) => ({ by: name, name })),
              ...(facets?.numbers ?? []).map(({ name }) => ({ by: `metadata:${name}`, name })),
            ].flatMap(({ by, name }) => [
              { value: by, label: `${signalOf(name).order[0]} first` },
              { value: `-${by}`, label: `${signalOf(name).order[1]} first` },
            ]),
            ...(facets?.metadata ?? []).flatMap(({ field }) => [
              { value: `metadata:${field}`, label: `${field}, A to Z` },
              { value: `-metadata:${field}`, label: `${field}, Z to A` },
            ]),
          ]}
        />
      </div>
      {!items ? (
        <Waiting>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-1">
            {Array.from({ length: 24 }, (_, i) => (
              <Skeleton key={i} className="aspect-4/3 h-auto w-full rounded-xs" />
            ))}
          </div>
        </Waiting>
      ) : items.total > 0 ? (
        <div className={cn("transition-opacity", found.isStale && "opacity-60")}>
          <Grid
            items={items}
            isList={isList}
            kind={kind}
            size={size}
            onWidth={onWidth}
            fields={fields}
            isChosen={choice.has}
            choosing={choice.size > 0}
            open={highlighted}
            onOpen={open}
            onPick={choice.pick}
            onPlay={setActive}
            onFrame={choice.frame}
            active={active}
            canChoose={canWrite}
            onColumns={setColumns}
          />
        </div>
      ) : isFiltered ? (
        <Empty
          icon={SearchX}
          title="No item matches"
          action={<Button onClick={() => set(NO_FILTER)}>Show all items</Button>}
        >
          Take away a filter or search for something else.
        </Empty>
      ) : (
        <Empty icon={Images} title="Nothing here yet">
          Somebody who manages data has to add files or texts first.
        </Empty>
      )}
      {canWrite && (
        <SelectionBar
          selected={choice.size}
          total={items?.total}
          everything={choice.everything}
          onEverything={choice.all}
          onClear={choice.clear}
        >
          <Actions dataset={dataset} choice={choice} />
        </SelectionBar>
      )}
      <Details
        itemId={openId}
        onClose={() => address.closePanel({ item: null })}
        steps={{
          at: at ?? -1,
          total: items?.total ?? 0,
          go: step,
          near: at === null ? [] : [items?.at(at + 1)?.id, items?.at(at - 1)?.id],
        }}
        canWrite={canWrite}
        onSimilar={onSimilar}
        tags={facets?.tags}
      />
    </Frame>
  );
}

/** Where an item is in the list. It is close to where it was last seen. */
function indexOf(
  at: (i: number) => Item | undefined,
  total: number,
  id: string | undefined,
  near: number | null,
) {
  if (near !== null && at(near)?.id === id) return near;
  for (let i = 0; i < Math.min(total, 2000); i++) if (at(i)?.id === id) return i;
  return near;
}

/** What is being prepared, what could not be opened, and what arrived while somebody looked. */
function News({ dataset, shown }: { dataset: Dataset; shown: number | null }) {
  const { set } = useAddress();
  const state = (state: "processing" | "failed") => ({
    queryKey: ["post", "/datasets/{dataset_id}/items/count", dataset.id, state],
    queryFn: ({ signal }: { signal: AbortSignal }) => countItems(dataset.id, { state }, signal),
  });
  const { data: waiting = 0 } = useQuery({
    ...state("processing"),
    refetchInterval: (q) => (q.state.data ? 2000 : 20_000),
  });
  const { data: failed = 0 } = useQuery(state("failed"));
  const isStuck = useNoWorker();
  const fresh = shown === null ? 0 : dataset.item_count - shown;

  // Near the top the list may move. Further down, somebody is looking at something.
  useEffect(() => {
    if (fresh === 0) return;
    const page = document.querySelector("[data-scroll]");
    if (fresh < 0 || (page?.scrollTop ?? 0) < 200) void refreshItems();
  }, [fresh]);
  const wasWaiting = useRef(waiting);
  useEffect(() => {
    if (wasWaiting.current > 0 && waiting === 0) void refreshItems();
    wasWaiting.current = waiting;
  }, [waiting]);

  if (!waiting && !failed && fresh <= 0) return null;
  return (
    <p className="num flex flex-wrap items-center gap-x-5 gap-y-1 pb-1 text-ink-2 text-small">
      {waiting > 0 && (
        <span className="flex items-center gap-2">
          {isStuck ? (
            <CircleAlert className="size-3.5 shrink-0 text-bad" aria-hidden />
          ) : (
            <Spinner className="size-3.5 text-ink-3" />
          )}
          {itemsOf(waiting)} {isStuck ? `wait to be prepared. ${NO_WORKER}` : "being prepared"}
        </span>
      )}
      {failed > 0 && (
        <TextButton className="text-bad" onClick={() => set({ ...NO_FILTER, state: "failed" })}>
          {itemsOf(failed)} could not be opened
        </TextButton>
      )}
      {fresh > 0 && (
        <TextButton
          onClick={() => {
            document.querySelector("[data-scroll]")?.scrollTo(0, 0);
            void refreshItems();
          }}
        >
          Show {count(fresh)} new {fresh === 1 ? "item" : "items"}
        </TextButton>
      )}
    </p>
  );
}
