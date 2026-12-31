/** The tasks of a project that are on no map, such as recordings, as a wall of their items. */
import { useInfiniteQuery } from "@tanstack/react-query";
import { ListChecks } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { http } from "@/api/client";
import { bitsOf, listBits } from "@/map/bits";
import { useProject } from "@/shell/project";
import { Button, Empty, LoadError, Spinner } from "@/ui";
import { fewestBeside } from "../datasets/words";
import { ItemsAt, type MapItem, type TaskFilter } from "./data";
import { everything } from "./slices";
import { type OnWall, Wall } from "./Wall";

const PATH = "/projects/{project_id}/tasks/cards";
const PAGE = 100;

/** The tasks that match, newest first, with what people said. More load as somebody scrolls. */
export function useTaskCards(projectId: string, filter: TaskFilter, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ["post", PATH, projectId, filter],
    enabled,
    queryFn: async ({ pageParam, signal }) => {
      const { data } = await http.POST(PATH, {
        params: { path: { project_id: projectId } },
        body: { filter, after: pageParam, limit: PAGE },
        signal,
      });
      return data!;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next,
    placeholderData: (before) => before,
  });
}

export function TaskCards({
  cards,
  total,
  size,
  onWidth,
  open,
  onOpen,
  selected,
  onSelect,
  onEverything,
  onClear,
}: {
  cards: ReturnType<typeof useTaskCards>;
  /** How many tasks match, when that is counted. */
  total: number | undefined;
  size: number | null;
  onWidth: (width: number) => void;
  /** The task whose details are open. */
  open: string | null;
  onOpen: (taskId: string) => void;
  selected?: ReadonlySet<string>;
  onSelect?: (selected: ReadonlySet<string>) => void;
  /** Selects all that match, also those that are not loaded. */
  onEverything?: () => void;
  /** Takes the filters away, where there are some. */
  onClear?: () => void;
}) {
  const { modality } = useProject();
  const rows = useMemo(() => cards.data?.pages.flatMap((p) => p.items) ?? [], [cards.data]);
  const count = rows.length;
  const items = useMemo(() => new ItemsAt(async () => []), []);
  useEffect(() => items.learn(rows.map((item, n) => ({ ...item, n }))), [items, rows]);

  const order = useMemo(() => Uint32Array.from({ length: count }, (_, n) => n), [count]);
  const slices = useMemo(() => [{ code: 0, from: 0, to: count }], [count]);
  const area = useMemo(() => {
    if (!selected?.size) return null;
    return bitsOf(
      count,
      rows.flatMap((item, n) => (selected.has(item.task!.id) ? [n] : [])),
    );
  }, [selected, rows, count]);
  const shown = useMemo(() => everything(count), [count]);
  const map: OnWall = {
    items,
    shown,
    points: { count },
    area,
    setArea: (bits) =>
      bits === shown
        ? onEverything?.()
        : onSelect?.(new Set(bits ? [...listBits(bits)].map((n) => rows[n]!.task!.id) : [])),
    layer: undefined,
    lowestFirst: false,
    search: null,
  };
  const { isFetching, hasNextPage, fetchNextPage } = cards;
  // The photos of the filter before keep their size until the new ones are there.
  const before = useRef(0);
  const all = hasNextPage ? Math.max(total ?? Number.POSITIVE_INFINITY, count + 1) : count;
  const most = cards.isPlaceholderData ? before.current : all;
  useEffect(() => {
    before.current = most;
  }, [most]);

  if (cards.error && !cards.data) return <LoadError error={cards.error} retry={cards.refetch} />;
  if (cards.isPending) {
    return (
      <div className="grid place-items-center py-20 text-ink-3">
        <Spinner className="size-6" />
      </div>
    );
  }
  if (!count) {
    return (
      <Empty
        icon={ListChecks}
        title={onClear ? "No task matches" : "No tasks yet"}
        action={onClear && <Button onClick={onClear}>Clear the filters</Button>}
      >
        {!onClear && "Each item of data you add becomes a task here."}
      </Empty>
    );
  }
  return (
    <Wall
      map={map}
      kind={modality}
      order={order}
      total={most}
      slices={slices}
      hasHeads={false}
      size={size}
      onWidth={onWidth}
      fewest={fewestBeside(modality)}
      hasTasks
      open={open ? rows.findIndex((item) => item.task!.id === open) : -1}
      onOpen={(item: MapItem) => onOpen(item.task!.id)}
      canChoose={!!onSelect}
      onEnd={() => hasNextPage && !isFetching && fetchNextPage()}
    />
  );
}
