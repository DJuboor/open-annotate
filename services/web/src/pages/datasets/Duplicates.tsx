/** The same file twice, and pictures that look alike, side by side: one stays, the others go. */
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Check, Copy, Expand } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { http, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { bytes, count, date, plural } from "@/lib/format";
import { useCan } from "@/shell/me";
import {
  Button,
  confirm,
  Empty,
  IconButton,
  LoadError,
  Page,
  Segmented,
  Skeleton,
  TextButton,
  Thumb,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { deleteItems, TagButton } from "./Actions";
import { editItems, finished, keepTogether } from "./changes";
import { useThisDataset } from "./Dataset";
import { Details, type Steps } from "./Details";
import { refreshItems, useFacets } from "./data";
import { type Dataset, type Item, itemsOf, nameOf } from "./words";

type Group = Schemas["DuplicateGroup"];
const KINDS = { all: undefined, copies: true, alike: false } as const;
type Kind = keyof typeof KINDS;
const PAGE = 60;

const keyOf = (group: Group) => `${group.exact}${group.items[0]!.id}`;

/** What stays of a group instead of the first one, because somebody chose it. */
type Stays = Schemas["Staying"] & {
  /** All of it, for good. The group is not shown any more. */
  isKept?: boolean;
};
const isOf = (group: Group) => (choice: Stays) =>
  choice.exact === group.exact &&
  choice.item_ids.every((id) => group.items.some((item) => item.id === id));

export default function Duplicates() {
  const dataset = useThisDataset();
  const { one, set, openPanel, closePanel } = useAddress();
  const canWrite = useCan("data.write");
  const kind = (one("same") ?? "all") as Kind;
  const exact = KINDS[kind];
  /** Of an upload, whose files have this id or a later one. */
  const since = one("since") ?? undefined;
  const { data, error, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery(
    {
      queryKey: ["get", "/datasets/{dataset_id}/duplicates", dataset.id, exact, since],
      queryFn: async ({ pageParam: offset, signal }) => {
        const { data } = await http.GET("/datasets/{dataset_id}/duplicates", {
          params: {
            path: { dataset_id: dataset.id },
            query: { exact, since, limit: PAGE, offset },
          },
          signal,
        });
        return data!;
      },
      initialPageParam: 0,
      getNextPageParam: (last, _, offset) =>
        offset + PAGE < last.group_count ? offset + PAGE : undefined,
      placeholderData: (before) => before,
    },
  );
  const [chosen, setChosen] = useState<readonly Stays[]>([]);
  const [isBusy, setBusy] = useState(false);
  const client = useQueryClient();
  const tags = useFacets(dataset.id).data?.tags ?? [];
  const all = data?.pages[0];
  const groups = (data?.pages.flatMap((p) => p.groups) ?? []).filter(
    (g) => !chosen.some((c) => c.isKept && isOf(g)(c)),
  );
  // A file can be among its copies and among the look-alikes. What somebody chose stays in both.
  const named = new Set(chosen.flatMap((c) => c.item_ids));
  const staysIn = (group: Group) => {
    const own = chosen.find(isOf(group))?.item_ids ?? group.stay;
    return group.items.map((i) => i.id).filter((id) => own.includes(id) || named.has(id));
  };
  const choose = (group: Group, own: Stays[]) =>
    setChosen((now) => [...now.filter((c) => !isOf(group)(c)), ...own]);
  const onClick = (group: Group, id: string) => {
    // The first click says which one stays. In larger groups, the next ones add to it, and to what
    // somebody kept before.
    const now = chosen.find(isOf(group))?.item_ids ?? (group.stay[1] ? group.stay : undefined);
    const isMore = now && group.items.length > 2;
    const next = !isMore ? [id] : now.includes(id) ? now.filter((i) => i !== id) : [...now, id];
    if (next.length) choose(group, [{ exact: group.exact, item_ids: next }]);
  };
  const keepAll = async (group: Group) => {
    const kept = { exact: group.exact, item_ids: group.items.map((i) => i.id), isKept: true };
    choose(group, [kept]);
    try {
      await keepTogether(dataset.id, kept.item_ids);
    } catch (problem) {
      toastError(problem);
    }
    setChosen((now) => now.filter((c) => c !== kept));
  };

  // Only the server knows all groups, so it counts what is left to go.
  const keep = chosen.map(({ exact, item_ids }) => ({ exact, item_ids }));
  const counting = {
    queryKey: ["post", "/datasets/{dataset_id}/duplicates/spare", dataset.id, exact, since, keep],
    queryFn: async () => {
      const { data } = await http.POST("/datasets/{dataset_id}/duplicates/spare", {
        params: { path: { dataset_id: dataset.id } },
        body: { exact, since, keep },
      });
      return data!.count;
    },
  };
  const counted = useQuery({
    ...counting,
    enabled: keep.length > 0,
    placeholderData: keepPreviousData,
  }).data;
  const spare = (keep.length ? counted : undefined) ?? all?.spare ?? 0;

  const editAll = async (action: "add_tags" | "delete", given: string[] = []) => {
    if (!all) return;
    setBusy(true);
    try {
      if (action === "delete") {
        const n = itemsOf(keep.length ? await client.fetchQuery(counting) : spare);
        setBusy(false);
        const yes = await confirm({
          title: `Delete ${n}?`,
          body: `${
            keep.length
              ? "What you chose stays. In the other groups one item stays"
              : `One item of each of the ${plural(all.group_count, "group")} stays`
          }: the one with labels, else the largest, else the oldest. Tasks and labels of what is deleted go with it. This cannot be undone.`,
          action: `Delete ${n}`,
          danger: true,
        });
        if (!yes) return;
        setBusy(true);
      }
      const { data: done } = await http.POST("/datasets/{dataset_id}/duplicates/edit", {
        params: { path: { dataset_id: dataset.id } },
        body: { exact, since, action, tags: given, keep },
      });
      if (done!.job) await finished(done!.job);
      const n = itemsOf(done!.count);
      toast(action === "delete" ? `${n} deleted` : `${n} tagged ${given.join(", ")}`);
    } catch (problem) {
      toastError(problem);
    }
    await refreshItems();
    setBusy(false);
  };

  const openId = one("item");
  const list = groups.flatMap((g) => g.items);
  const at = list.findIndex((i) => i.id === openId);
  const steps: Steps = {
    at,
    total: list.length,
    go: (by) => {
      const next = list[at + by];
      if (next) set({ item: next.id });
    },
    near: [list[at + 1]?.id, list[at - 1]?.id],
  };

  if (error && !data) return <LoadError error={error} retry={refetch} />;
  return (
    <Page title="Duplicates" width="fluid">
      <div className="mb-8 flex flex-wrap items-end gap-x-6 gap-y-4">
        <div className="min-w-0 flex-1 max-sm:basis-full">
          {all && groups.length > 0 && (
            <>
              <h2 className="num font-[640] text-title">
                {spare ? `${itemsOf(spare)} could go` : "Everything stays"}
              </h2>
              <p className="num mt-0.5 max-w-[66ch] text-pretty text-body text-ink-2">
                {plural(all.group_count, "group")}. In each, one is chosen to stay: the one with
                labels, else the largest, else the oldest.
                {canWrite && " Choose another one with a click."}
              </p>
            </>
          )}
          {since && (
            <p className="mt-0.5 text-body text-ink-2">
              These are the groups with files of your upload.{" "}
              <TextButton onClick={() => set({ since: null })}>Show all groups</TextButton>
            </p>
          )}
        </div>
        {(groups.length > 0 || kind !== "all") && (
          <Segmented
            aria-label="Which duplicates"
            value={kind}
            onChange={(to) => set({ same: to === "all" ? null : to })}
            options={[
              { value: "all", label: "All" },
              { value: "copies", label: "Same file" },
              { value: "alike", label: "Look alike" },
            ]}
          />
        )}
        {canWrite && groups.length > 0 && spare > 0 && (
          <div className="flex gap-2">
            <TagButton
              label="Tag them"
              heading={`${itemsOf(spare)}, without those that stay`}
              tags={tags}
              canCreate
              onPick={(tag) => void editAll("add_tags", [tag])}
            />
            <Button
              size="sm"
              variant="danger"
              loading={isBusy}
              onClick={() => void editAll("delete")}
            >
              Delete {itemsOf(spare)}
            </Button>
          </div>
        )}
      </div>
      {!all ? (
        <Waiting>
          <div className="grid gap-x-8 gap-y-9 lg:grid-cols-2">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-44 w-full rounded-md" />
            ))}
          </div>
        </Waiting>
      ) : !groups.length ? (
        <Empty icon={Copy} title="No duplicates">
          {kind === "alike"
            ? "No two pictures look nearly the same, apart from groups that somebody kept."
            : "Every file is here once, apart from groups that somebody kept. Files are compared by what is in them, and pictures also by how they look."}
        </Empty>
      ) : (
        <ul className="grid gap-x-8 gap-y-9 lg:grid-cols-2 min-[1800px]:grid-cols-3">
          {groups.map((group) => (
            <Cluster
              key={keyOf(group)}
              dataset={dataset}
              group={group}
              stays={staysIn(group)}
              onChoose={(id) => onClick(group, id)}
              onKeepAll={() => void keepAll(group)}
              canWrite={canWrite}
              onOpen={(id) => openPanel({ item: id })}
            />
          ))}
        </ul>
      )}
      {hasNextPage && (
        <More isLoading={isFetchingNextPage} onMore={() => void fetchNextPage()}>
          Show more groups
        </More>
      )}
      <Details
        itemId={openId}
        onClose={() => closePanel({ item: null })}
        steps={steps}
        canWrite={canWrite}
        tags={tags}
      />
    </Page>
  );
}

/** Loads more when the end of the list comes near. The button is for those who get there first. */
function More({
  isLoading,
  onMore,
  children,
}: {
  isLoading: boolean;
  onMore: () => void;
  children: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const more = useRef(onMore);
  more.current = onMore;
  useEffect(() => {
    if (isLoading) return;
    const watch = new IntersectionObserver(([e]) => e?.isIntersecting && more.current(), {
      rootMargin: "800px",
    });
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, [isLoading]);
  return (
    <div ref={box} className="mt-8 flex justify-center">
      <Button loading={isLoading} onClick={onMore}>
        {children}
      </Button>
    </div>
  );
}

function Cluster({
  dataset,
  group,
  stays,
  onChoose,
  onKeepAll,
  canWrite,
  onOpen,
}: {
  dataset: Dataset;
  group: Group;
  stays: readonly string[];
  onChoose: (id: string) => void;
  onKeepAll: () => void;
  canWrite: boolean;
  onOpen: (id: string) => void;
}) {
  const [isBusy, setBusy] = useState(false);
  const others = group.items.filter((i) => !stays.includes(i.id)).map((i) => i.id);
  // Of very large groups only the beginning is here. Those are cleaned up all at once.
  const isWhole = group.count === group.items.length;
  const act = async (work: Promise<void>) => {
    setBusy(true);
    await work;
    setBusy(false);
  };
  return (
    <li className={cn("min-w-0", group.items.length > 3 && "col-span-full")}>
      <div className="mb-2.5 flex min-h-9 flex-wrap items-center gap-x-1.5 gap-y-1">
        <h3 className="num mr-auto font-[580] text-body max-sm:basis-full">
          {group.exact
            ? `The same file ${count(group.count)} times`
            : `${count(group.count)} that look alike`}
        </h3>
        {canWrite && isWhole && (
          <>
            <Button size="sm" variant="ghost" onClick={onKeepAll}>
              Keep all
            </Button>
            {others.length > 0 && (
              <>
                <TagButton
                  label={`Tag ${count(others.length)}`}
                  tags={[]}
                  canCreate
                  onPick={(tag) =>
                    void act(
                      editItems(
                        dataset.id,
                        { item_ids: others },
                        { action: "add_tags", tags: [tag] },
                        (n) => `${n} tagged ${tag}`,
                      ),
                    )
                  }
                />
                <Button
                  size="sm"
                  loading={isBusy}
                  onClick={() => void act(deleteItems(dataset, { item_ids: others }, () => {}))}
                >
                  Delete {count(others.length)}
                </Button>
              </>
            )}
          </>
        )}
      </div>
      <div
        className={cn(
          "grid gap-2",
          group.items.length === 2 && "grid-cols-2",
          group.items.length === 3 && "grid-cols-3",
          group.items.length > 3 && "grid-cols-[repeat(auto-fill,minmax(9rem,1fr))]",
        )}
      >
        {group.items.map((item) => (
          <One
            key={item.id}
            item={item}
            stays={stays.includes(item.id)}
            canChoose={canWrite}
            onKeep={() => onChoose(item.id)}
            onOpen={() => onOpen(item.id)}
          />
        ))}
      </div>
    </li>
  );
}

function One({
  item,
  stays,
  canChoose,
  onKeep,
  onOpen,
}: {
  item: Item;
  stays: boolean;
  canChoose: boolean;
  onKeep: () => void;
  onOpen: () => void;
}) {
  return (
    <div className="min-w-0">
      <div className="group/one relative">
        <button
          type="button"
          aria-pressed={canChoose ? stays : undefined}
          aria-label={canChoose ? `Keep ${item.key}` : `Open ${item.key}`}
          onClick={canChoose ? onKeep : onOpen}
          className={cn(
            "relative block w-full rounded-md outline-2 outline-offset-2 transition-[opacity,outline-color]",
            canChoose && stays ? "outline-accent" : "outline-transparent",
            canChoose && !stays && "opacity-55 hover:opacity-100",
          )}
        >
          <Thumb item={item} className="aspect-4/3 w-full rounded-md" />
          {canChoose && stays && (
            <span className="absolute top-2 left-2 flex h-6.5 items-center gap-1 rounded-full bg-accent pr-2.5 pl-1.5 font-[600] text-caption text-on-accent">
              <Check className="size-3.5" strokeWidth={3} aria-hidden />
              Stays
            </span>
          )}
        </button>
        {canChoose && (
          <span className="absolute right-1.5 bottom-1.5 rounded-sm bg-raised opacity-0 shadow-card transition-opacity focus-within:opacity-100 group-hover/one:opacity-100 pointer-coarse:opacity-100">
            <IconButton size="xs" icon={Expand} label={`Open ${nameOf(item)}`} onClick={onOpen} />
          </span>
        )}
      </div>
      <p title={item.key} className="mt-2 truncate font-[540] text-small">
        {nameOf(item)}
      </p>
      <p className="num truncate text-caption text-ink-3">
        {[
          item.width && `${item.width} × ${item.height}`,
          item.size_bytes != null && bytes(item.size_bytes),
          date(item.created_at),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </div>
  );
}
