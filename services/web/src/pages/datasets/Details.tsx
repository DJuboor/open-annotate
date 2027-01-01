/** One item as large as the window: the thing itself, and beside it everything known about it. */
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileX,
  MoreHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { Dialog } from "radix-ui";
import { type ReactNode, type TouchEvent, useEffect, useMemo, useRef, useState } from "react";
import { api, http, queries } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { bytes, count, dateTime } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import {
  Badge,
  Button,
  copyText,
  Empty,
  IconButton,
  LoadError,
  Menu,
  type MenuEntry,
  Notice,
  Skeleton,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import type { Way } from "../explore/data";
import { deleteItems, TagButton } from "./Actions";
import { patchItem, refreshItems, useDataset } from "./data";
import { extentOf } from "./fields";
import { Labeled, labelsOf, useLabelsOf } from "./Labeled";
import { Metadata } from "./Metadata";
import { Preview } from "./preview/Preview";
import { Similar, titleOf, useSimilar } from "./Similar";
import { type ItemDetail, isNamed, isRead, kindOf, nameOf, signalOf } from "./words";

/** What does something else with the arrow keys. */
const HAS_ARROWS = "input, video, audio, [role=slider]";

/** The way from an item to the others of a list. */
export interface Steps {
  /** Where it is, counted from 0, or -1 while nobody knows. */
  at: number;
  total: number;
  /** Its group, where an item can be in several. It is counted in that, and not in all of them. */
  group?: { from: number; to: number };
  go: (by: number) => void;
  /** The ids of the next one and the one before. They are loaded ahead. */
  near: (string | undefined)[];
}

export function Details({
  itemId,
  onClose,
  steps,
  canWrite,
  onSimilar,
  tags,
}: {
  itemId: string | null;
  onClose: () => void;
  /** Left out where the item belongs to no list. */
  steps?: Steps;
  canWrite: boolean;
  /** Left out where nothing can be compared. */
  onSimilar?: (id: string, way: Way | null) => void;
  tags?: [string, number][];
}) {
  const {
    data: item,
    error,
    refetch,
  } = api.useQuery(
    "get",
    "/items/{item_id}",
    { params: { path: { item_id: itemId ?? "" } } },
    {
      enabled: !!itemId,
      placeholderData: (before) => before,
      refetchInterval: (q) => (q.state.data?.state === "processing" ? 2000 : false),
    },
  );

  const key = {
    group: "This item",
    inSheet: true,
    repeat: true,
    when: (e: KeyboardEvent) => !(e.target as Element).closest(HAS_ARROWS),
  };
  useShortcuts(
    [
      {
        ...key,
        keys: ["arrowright", "arrowdown"],
        label: "Next item",
        run: () => steps?.go(1),
      },
      {
        ...key,
        keys: ["arrowleft", "arrowup"],
        label: "Previous item",
        run: () => steps?.go(-1),
      },
    ],
    !!itemId && !!steps,
  );

  // The list behind stays as it is while somebody goes through it, so that the next one is the
  // next one. What was changed on the way counts when they are back.
  const isOpen = useRef(false);
  const hasChanged = useRef(false);
  useEffect(() => {
    isOpen.current = !!itemId;
    if (itemId || !hasChanged.current) return;
    hasChanged.current = false;
    void refreshItems();
  }, [itemId]);
  const changed = () => {
    if (isOpen.current) hasChanged.current = true;
    else void refreshItems(); // an undo after it was closed
  };

  const swipe = useSwipe(steps?.go);
  const [open, setOpen] = useState<string | null | undefined>();
  // The labels of the last project somebody looked at stay chosen from item to item.
  const [project, setProject] = useState<string | null>(null);
  const uses = item?.uses ?? [];
  const use =
    open === null ? undefined : (uses.find((u) => u.task_id === open) ?? bestOf(uses, project));
  const shown = useLabelsOf(use);
  const drawn = useMemo(
    () =>
      shown.set && shown.schema
        ? { labels: shown.set.annotations, schema: shown.schema }
        : undefined,
    [shown.set, shown.schema],
  );
  const isStale = !!item && item.id !== itemId;
  const [after, before] = steps?.near ?? [];
  const { from, to } = steps?.group ?? { from: 0, to: steps?.total ?? 0 };
  useEffect(() => {
    if (isStale) return; // the one that somebody waits for comes first
    for (const id of [after, before]) if (id) void loadAhead(id, project);
  }, [isStale, after, before, project]);

  return (
    <Dialog.Root open={!!itemId} onOpenChange={(isOpen) => !isOpen && onClose()} modal={false}>
      <Dialog.Portal>
        <Dialog.Content
          aria-describedby={undefined}
          data-sheet=""
          onInteractOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
          className="fixed inset-0 z-30 flex animate-fade flex-col bg-canvas outline-none"
        >
          <header className="flex h-14 shrink-0 items-center gap-1 pr-2 pl-4 max-md:pt-[env(safe-area-inset-top)] sm:pr-3 sm:pl-5">
            <Dialog.Title
              title={item?.key}
              className="mr-auto min-w-0 truncate font-[620] text-reading"
            >
              {item ? nameOf(item) : "Item"}
            </Dialog.Title>
            {steps && steps.at >= 0 && (
              <>
                <span className="num mr-1 shrink-0 text-ink-3 text-small">
                  {count(steps.at + 1 - from)} of {count(to - from)}
                </span>
                <IconButton
                  icon={ChevronLeft}
                  label="Previous"
                  keys="arrowleft"
                  disabled={steps.at === 0}
                  onClick={() => steps.go(-1)}
                />
                <IconButton
                  icon={ChevronRight}
                  label="Next"
                  keys="arrowright"
                  disabled={steps.at + 1 >= steps.total}
                  onClick={() => steps.go(1)}
                />
              </>
            )}
            {item && <More item={item} canWrite={canWrite} onDeleted={onClose} />}
            <Dialog.Close asChild>
              <IconButton icon={X} label="Close" keys="escape" />
            </Dialog.Close>
          </header>
          {error ? (
            <LoadError error={error} retry={refetch} className="pt-24" />
          ) : (
            <div className="flex min-h-0 flex-1 max-md:flex-col max-md:overflow-y-auto">
              <div
                {...swipe}
                className={cn(
                  "relative min-h-0 min-w-0 shrink-0 overflow-auto bg-stage transition-opacity md:flex-1 md:rounded-tr-lg",
                  item && isRead(item.modality) ? "max-md:max-h-[60dvh]" : "max-md:h-[46dvh]",
                  isStale && "opacity-60",
                )}
              >
                {item?.state === "failed" ? (
                  <Failed item={item} canWrite={canWrite} />
                ) : item ? (
                  <Preview key={item.id} item={item} drawn={drawn} />
                ) : (
                  <Skeleton className="absolute inset-0 size-full rounded-none" />
                )}
              </div>
              <div className="shrink-0 px-5 pt-5 pb-10 md:w-92 md:overflow-y-auto md:pt-1">
                {item ? (
                  <Facts
                    item={item}
                    canWrite={canWrite}
                    onSimilar={onSimilar}
                    tags={tags ?? []}
                    onChanged={changed}
                  >
                    <Labeled
                      uses={uses}
                      open={use?.task_id ?? null}
                      onOpen={(task) => {
                        setOpen(task);
                        const chosen = uses.find((u) => u.task_id === task);
                        if (chosen) setProject(chosen.project_id);
                      }}
                      shown={shown}
                    />
                  </Facts>
                ) : (
                  <Waiting>
                    <Skeleton className="w-1/2" />
                    <Skeleton className="mt-3 w-2/3" />
                    <Skeleton className="mt-8 h-32 w-full" />
                  </Waiting>
                )}
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Kinds that are read from the top and are as long as they are. */

/** The next or the previous item with a finger, unless the finger does something else there. */
/** Whose labels are drawn at first: those of this project, else finished ones. */
const bestOf = (uses: ItemDetail["uses"], project: string | null) =>
  uses.find((u) => u.project_id === project) ?? uses.find((u) => u.state === "done") ?? uses[0];

/** An item with its picture and its labels, so that nobody waits who goes through many. */
async function loadAhead(id: string, project: string | null): Promise<void> {
  const about = api.queryOptions("get", "/items/{item_id}", { params: { path: { item_id: id } } });
  const item = await queries.fetchQuery(about).catch(() => null); // asked for again when it opens
  if (!item) return;
  if (item.modality === "image" && item.url) new Image().src = item.url;
  const use = bestOf(item.uses, project);
  if (use && use.state !== "todo") void queries.prefetchQuery(labelsOf(use.task_id));
}

function useSwipe(onStep?: (by: number) => void) {
  const from = useRef<{ x: number; y: number } | null>(null);
  return {
    onTouchStart: (e: TouchEvent) => {
      const busy = (e.target as Element).closest("video, audio, [data-stage]");
      const touch = e.touches[0]!;
      from.current = busy || e.touches.length > 1 ? null : { x: touch.clientX, y: touch.clientY };
    },
    onTouchEnd: (e: TouchEvent) => {
      const start = from.current;
      const touch = e.changedTouches[0];
      from.current = null;
      if (!start || !touch) return;
      const [x, y] = [touch.clientX - start.x, touch.clientY - start.y];
      if (Math.abs(x) > 56 && Math.abs(x) > 2 * Math.abs(y)) onStep?.(x < 0 ? 1 : -1);
    },
  };
}

function More({
  item,
  canWrite,
  onDeleted,
}: {
  item: ItemDetail;
  canWrite: boolean;
  onDeleted: () => void;
}) {
  const { data: dataset } = useDataset(item.dataset_id);
  const items: MenuEntry[] = [];
  // Of a medical image people get the copy, which only this page reads.
  if (item.url && item.modality !== "volume") {
    items.push({
      label: "Open the original file",
      icon: ArrowUpRight,
      onSelect: () => window.open(item.url!, "_blank", "noreferrer"),
    });
  }
  if (canWrite && dataset) {
    items.push({
      label: "Delete this item",
      icon: Trash2,
      danger: true,
      onSelect: () => void deleteItems(dataset, { item_ids: [item.id] }, onDeleted),
    });
  }
  if (!items.length) return null;
  return (
    <Menu trigger={<IconButton icon={MoreHorizontal} label="More for this item" />} items={items} />
  );
}

function Failed({ item, canWrite }: { item: ItemDetail; canWrite: boolean }) {
  const again = async () => {
    await http
      .POST("/datasets/{dataset_id}/items/reprocess", {
        params: { path: { dataset_id: item.dataset_id } },
        body: { items: { item_ids: [item.id] } },
      })
      .catch(toastError);
    await refreshItems();
  };
  return (
    <Empty
      icon={FileX}
      title="This could not be opened"
      action={canWrite && <Button onClick={again}>Try again</Button>}
    >
      {item.error}
    </Empty>
  );
}

function Facts({
  item,
  canWrite,
  onSimilar,
  tags,
  onChanged,
  children,
}: {
  item: ItemDetail;
  canWrite: boolean;
  onSimilar?: (id: string, way: Way | null) => void;
  tags: [string, number][];
  /** Its tags or its metadata are others now. */
  onChanged: () => void;
  /** Its labels. */
  children: ReactNode;
}) {
  const client = useQueryClient();
  const { set } = useAddress();
  const path = { params: { path: { item_id: item.id } } };
  const save = api.useMutation("patch", "/items/{item_id}", {
    onSuccess: (next) => {
      client.setQueryData(api.queryOptions("get", "/items/{item_id}", path).queryKey, next);
      patchItem(client, next);
      void client.invalidateQueries({ queryKey: ["get", "/datasets/{dataset_id}/facets"] });
      onChanged();
    },
    onError: toastError,
  });
  const change = (body: { tags?: string[]; metadata?: Record<string, unknown> }, said: string) => {
    const before = "tags" in body ? { tags: item.tags } : { metadata: item.metadata };
    save.mutate(
      { ...path, body },
      {
        onSuccess: () =>
          toast(said, { label: "Undo", run: () => save.mutate({ ...path, body: before }) }),
      },
    );
  };
  const similar = useSimilar(item);
  // The facts about the file say these already.
  const signals = Object.entries(item.signals).filter(
    ([name]) => !["file_mb", "seconds", "pages", "slices"].includes(name),
  );
  const place = item.uri?.startsWith("upload") ? null : item.uri;

  return (
    <div className="space-y-8">
      {item.notes.length > 0 && (
        <Notice tone="warn">
          {item.notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </Notice>
      )}
      {item.speech && (
        <Part title="What is said">
          <p
            dir="auto"
            className="max-h-72 select-text overflow-y-auto whitespace-pre-line text-body leading-[1.5]"
          >
            {item.speech}
          </p>
          <p className="mt-2 text-ink-3 text-small">
            A small model wrote this down, and it makes mistakes.
          </p>
        </Part>
      )}

      <Part title="Labels">{children}</Part>

      <Part title="Tags">
        <div className="flex flex-wrap items-center gap-1.5">
          {item.tags.map((tag) => (
            <Badge key={tag} className="h-6">
              {tag}
              {canWrite && (
                <button
                  type="button"
                  aria-label={`Take off ${tag}`}
                  className="rounded-xs text-ink-3 hover:text-ink"
                  onClick={() =>
                    change({ tags: item.tags.filter((t) => t !== tag) }, `${tag} taken off`)
                  }
                >
                  <X className="size-3" aria-hidden />
                </button>
              )}
            </Badge>
          ))}
          {canWrite ? (
            <TagButton
              label="Add tag"
              keys="t"
              tags={tags.filter(([t]) => !item.tags.includes(t))}
              canCreate
              onPick={(tag) => change({ tags: [...item.tags, tag] }, `Tagged ${tag}`)}
            />
          ) : (
            !item.tags.length && <p className="text-ink-3 text-small">None</p>
          )}
        </div>
      </Part>

      <Part title="Metadata">
        <Metadata
          key={item.id}
          metadata={item.metadata}
          canWrite={canWrite}
          onChange={(metadata, said) => change({ metadata }, said)}
        />
      </Part>

      {similar && (
        <Part title={titleOf(similar)}>
          <Similar
            found={similar}
            kind={item.modality}
            onOpen={(id) => set({ item: id })}
            onAll={onSimilar && ((way) => onSimilar(item.id, way))}
          />
        </Part>
      )}

      <Part title="File">
        <Rows
          rows={[
            ["Kind", kindOf(item.modality)],
            [item.duration_ms == null ? "Size" : "Length", extentOf(item)],
            [
              "Frames",
              item.fps &&
                item.frame_count &&
                `${count(item.frame_count)} at ${item.fps} per second`,
            ],
            ["File size", item.size_bytes != null && bytes(item.size_bytes)],
            ["Added", dateTime(item.created_at)],
            [
              item.uri ? "Path" : "Name",
              isNamed(item.key) && <Copied key="path" text={item.key} />,
            ],
            [
              "Stored in",
              place ? (
                <Copied key="place" text={place} />
              ) : (
                item.uri && "The storage of this installation"
              ),
            ],
          ]}
        />
      </Part>

      {signals.length > 0 && (
        <Part title="Measured">
          <Rows
            rows={signals.map(([name, value]) => [
              signalOf(name).name,
              signalOf(name).format(value),
            ])}
          />
        </Part>
      )}
    </div>
  );
}

const Copied = ({ text }: { text: string }) => (
  <span className="flex items-start justify-end gap-1">
    <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    <IconButton
      icon={Copy}
      label="Copy"
      size="xs"
      className="-my-1"
      onClick={() => copyText(text).then(() => toast("Copied"), toastError)}
    />
  </span>
);

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 font-[620] text-body">{title}</h3>
      {children}
    </section>
  );
}

function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="space-y-1 text-small">
      {rows
        .filter(([, value]) => value)
        .map(([name, value]) => (
          <div key={name} className="flex gap-4">
            <dt className="shrink-0 text-ink-3">{name}</dt>
            <dd className="num ml-auto min-w-0 text-right">{value}</dd>
          </div>
        ))}
    </dl>
  );
}
