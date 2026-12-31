/** The tasks of a project as rows, for reading and sorting out what a picture does not show. */
import { ListChecks, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAddress } from "@/lib/address";
import { clock, count, percent } from "@/lib/format";
import { useProject } from "@/shell/project";
import {
  Ago,
  Badge,
  Button,
  ButtonLink,
  type Column,
  DataTable,
  Empty,
  ItemName,
  LoadError,
  PlayButton,
  type Sort,
  StateLabel,
  Thumb,
  useSoundKey,
} from "@/ui";
import { Faces } from "../projects/parts";
import type { TaskRow, useTasks } from "../projects/tasks/data";

export function TaskTable({
  tasks,
  open,
  linkTo,
  selected,
  onSelect,
  batchName,
  isFiltered,
  onClear,
  canAdd,
  byFinished,
  sort,
  onSort,
}: {
  tasks: ReturnType<typeof useTasks>;
  /** The task whose details are open. */
  open: string | null;
  linkTo: (taskId: string) => string;
  selected?: ReadonlySet<string>;
  onSelect?: (selected: ReadonlySet<string>) => void;
  /** Left out where the tasks are all in the same batch. */
  batchName?: (id: string | null) => string | undefined;
  isFiltered: boolean;
  onClear: () => void;
  canAdd: boolean;
  /** The list is about when tasks were finished. */
  byFinished: boolean;
  sort: Sort | null;
  onSort: (sort: Sort) => void;
}) {
  const project = useProject();
  const { openPanel } = useAddress();
  const { ref, width } = useWidth();
  useSoundKey(null, { enabled: project.modality === "audio" });
  const rows = tasks.data?.pages.flatMap((p) => p.items) ?? [];
  const columns = columnsFor(project.modality, width, rows, batchName, byFinished);
  if (tasks.error && !tasks.data) return <LoadError error={tasks.error} retry={tasks.refetch} />;
  return (
    <div ref={ref}>
      <DataTable
        label="Tasks"
        // On a phone the bar of the chosen ones selects all, and its line is another row here.
        className="max-sm:[&>[role=row]]:sr-only"
        rows={rows}
        rowKey={(t) => t.id}
        rowHeight={56}
        columns={columns}
        current={open}
        to={(t) => linkTo(t.id)}
        selected={selected}
        onSelect={onSelect}
        sort={sort}
        onSort={onSort}
        onEndReached={() => tasks.hasNextPage && !tasks.isFetching && tasks.fetchNextPage()}
        loading={tasks.isPending || tasks.isFetchingNextPage}
        empty={
          isFiltered ? (
            <Empty
              title="No task matches"
              action={<Button onClick={onClear}>Clear the filters</Button>}
            />
          ) : (
            <Empty
              icon={ListChecks}
              title="No tasks yet"
              action={
                canAdd ? (
                  <Button variant="primary" icon={Plus} onClick={() => openPanel({ add: "1" })}>
                    Add data
                  </Button>
                ) : (
                  <ButtonLink to={`/projects/${project.id}`}>Back to the overview</ButtonLink>
                )
              }
            >
              Each item of data you add becomes a task here.
            </Empty>
          )
        }
      />
    </div>
  );
}

/** How much room the table has, which also changes when details open next to it. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1200);
  useEffect(() => {
    if (!ref.current) return;
    const watch = new ResizeObserver(([e]) => e && setWidth(e.contentRect.width));
    watch.observe(ref.current);
    return () => watch.disconnect();
  }, []);
  return { ref, width };
}

const NONE = <span className="text-ink-4">–</span>;

function columnsFor(
  modality: Parameters<typeof Thumb>[0]["item"]["modality"],
  width: number,
  rows: TaskRow[],
  batchName: ((id: string | null) => string | undefined) | undefined,
  byFinished: boolean,
): Column<TaskRow>[] {
  // A column in which no row says anything is left out.
  const some = (has: (task: TaskRow) => unknown) => rows.some(has);
  const isAudio = modality === "audio";
  const medium = width >= 600;
  const wide = width >= 900;
  const columns: (Column<TaskRow> | false)[] = [
    {
      id: "item",
      header: "Item",
      width: "minmax(9rem,3fr)",
      lead: isAudio
        ? (t) => (
            <span className="relative">
              {!medium && <Thumb item={{ ...t, modality }} className="h-10 w-13" />}
              <PlayButton
                recording={{ ...t, id: t.item_id }}
                className={medium ? "size-9" : "absolute inset-0 m-auto size-8 bg-raised/90"}
              />
            </span>
          )
        : undefined,
      cell: (t) => (
        <span className="flex min-w-0 items-center gap-3">
          {(isAudio ? medium : t.thumb_url || !t.preview) && (
            <span aria-hidden>
              <Thumb item={{ ...t, modality }} className={isAudio ? "h-10 w-28" : "h-10 w-13"} />
            </span>
          )}
          <span className="min-w-0">
            <span className="flex items-center gap-2">
              <ItemName name={t.item_key} className="font-medium" />
              {t.is_gold && <Badge>Known answer</Badge>}
            </span>
            <span aria-hidden className="block truncate text-caption text-ink-3">
              {t.skip_reason ?? t.preview ?? (t.duration_ms != null && clock(t.duration_ms, 0))}
            </span>
          </span>
        </span>
      ),
    },
    {
      id: "state",
      header: "State",
      width: "7.5rem",
      phone: "aside",
      cell: (t) => <StateLabel state={t.state} />,
    },
    medium &&
      some((t) => t.people.length) && {
        id: "people",
        header: "People",
        width: "6.5rem",
        cell: (t) =>
          t.people.length ? (
            <Faces people={[...new Map(t.people.map((p) => [p.user.id, p.user])).values()]} />
          ) : (
            NONE
          ),
      },
    wide &&
      !!batchName && {
        id: "batch",
        header: "Batch",
        width: "minmax(6rem,1fr)",
        cell: (t) => <span className="truncate text-ink-2">{batchName(t.batch_id) ?? "–"}</span>,
      },
    wide &&
      some((t) => t.agreement !== null) && {
        id: "agreement",
        header: "Agreement",
        width: "6rem",
        align: "right",
        cell: (t) => (t.agreement === null ? NONE : percent(t.agreement)),
      },
    width >= 800 &&
      some((t) => t.annotation_count) && {
        id: "labels",
        header: "Labels",
        width: "5.5rem",
        align: "right",
        sortable: true,
        cell: (t) => (t.annotation_count ? count(t.annotation_count) : NONE),
      },
    wide &&
      some((t) => t.comment_count) && {
        id: "comments",
        header: "Comments",
        width: "6rem",
        align: "right",
        cell: (t) => (t.comment_count ? count(t.comment_count) : NONE),
      },
    medium && {
      id: "changed",
      header: byFinished ? "Finished" : "Changed",
      width: "7rem",
      cell: (t) => <Ago value={byFinished ? t.completed_at : t.updated_at} />,
    },
  ];
  return columns.filter((c) => c !== false);
}
