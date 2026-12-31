/** What the pages about quality have in common. */
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { useProject } from "@/shell/project";
import {
  Ago,
  IconButton,
  ItemName,
  Notice,
  Select,
  Skeleton,
  type Sort,
  Spinner,
  TextButton,
  Thumb,
  Tooltip,
  Waiting,
} from "@/ui";

interface Computed {
  computed_at: string | null;
  refreshing: boolean;
  refresh_error: string | null;
  sampled?: boolean;
}

/** Asks again while the server is counting. Pass it as the options of a query. */
export const whileCounting = {
  refetchInterval: (q: { state: { data?: Computed } }) =>
    q.state.data?.refreshing ? 1500 : (false as const),
};

export function useQuality() {
  const { id } = useProject();
  return api.useQuery(
    "get",
    "/projects/{project_id}/quality",
    { params: { path: { project_id: id } } },
    whileCounting,
  );
}

/** When the numbers were counted, and whether newer ones are on their way. */
export function Counted({ of }: { of: Computed }) {
  if (!of.computed_at) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-1.5">
      {of.refreshing && <Spinner className="size-3" />}
      <span>
        Counted <Ago value={of.computed_at} />
        {of.refreshing && ", counting again now"}
        {of.sampled && ". Estimated from a random part of the tasks"}
      </span>
      {of.refresh_error && (
        <Tooltip content={of.refresh_error}>
          <span className="text-bad">Counting again did not work</span>
        </Tooltip>
      )}
    </p>
  );
}

/** In place of numbers that do not exist yet. An empty list would look like a result. */
export function NotCounted({ of }: { of: Computed }) {
  if (of.refresh_error)
    return (
      <Notice tone="bad" title="Counting did not work">
        {of.refresh_error}. It is tried again in a few minutes.
      </Notice>
    );
  return (
    <div>
      <p className="mb-6 flex items-center gap-2 text-ink-2 text-body">
        <Spinner className="size-4 text-ink-3" />
        Counting for the first time. In a large project this takes a minute; you can leave this
        page.
      </p>
      <Rows />
    </div>
  );
}

/** A page before its numbers: the answer, its chart, and pictures below. */
export function Rows() {
  return (
    <Waiting>
      <div className="grid gap-x-14 gap-y-8 lg:grid-cols-[5fr_7fr]">
        <div>
          <Skeleton className="h-16 w-44 rounded-md" />
          <Skeleton className="mt-5 h-5 w-full max-w-md" />
          <Skeleton className="mt-2.5 h-5 w-2/3 max-w-md" />
        </div>
        <Skeleton className="h-44 rounded-md" />
      </div>
      <div className="mt-14 grid grid-cols-2 gap-5 lg:grid-cols-4">
        {[1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="aspect-[4/3] h-auto w-full rounded-md" />
        ))}
      </div>
    </Waiting>
  );
}

/**
 * How every page about quality begins: its one number, what it means, what to do about it, and the
 * chart that shows it next to it.
 */
export function Answer({
  value,
  children,
  actions,
  below,
  chart,
}: {
  value: ReactNode;
  /** The sentence that says what the number means. It may lead to what it names. */
  children: ReactNode;
  actions?: ReactNode;
  /** Small print, such as when it was counted. */
  below?: ReactNode;
  chart?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "grid items-center gap-x-14 gap-y-8",
        !!chart && "lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]",
      )}
    >
      <div className="min-w-0">
        <p className="num font-[620] text-[clamp(3.25rem,5.6vw,4.75rem)] leading-none tracking-[-0.045em]">
          {value}
        </p>
        <div className="mt-4 max-w-[46ch] text-pretty text-heading">{children}</div>
        {actions && <div className="mt-5 flex flex-wrap items-center gap-2.5">{actions}</div>}
        {below && <div className="mt-4 text-caption text-ink-3">{below}</div>}
      </div>
      {chart && <div className="min-w-0">{chart}</div>}
    </div>
  );
}

const IN_TEXT =
  "rounded-xs font-[600] underline decoration-line-2 underline-offset-4 transition-colors hover:decoration-ink";

/** Something that a sentence names, and that opens what is behind it. */
export const Named = ({
  onClick,
  end,
  children,
}: {
  onClick: () => void;
  /** The period after it. A browser would move it to a line of its own. */
  end?: string;
  children: ReactNode;
}) => (
  <button type="button" onClick={onClick} className="group/named text-left">
    <span className={cn(IN_TEXT, "group-hover/named:decoration-ink")}>{children}</span>
    {end}
  </button>
);
export const NamedLink = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link to={to} viewTransition className={IN_TEXT}>
    {children}
  </Link>
);

/** Pictures in a grid that keeps two of them next to each other on a phone. */
export const PICTURES =
  "grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] sm:gap-x-5";

/** The same inside of a sheet. */
export const IN_SHEET = "grid grid-cols-2 gap-x-3.5 gap-y-5 sm:grid-cols-3";

/** An item as a picture that leads somewhere, with a line or two about it below. */
export function PictureLink({
  task,
  to,
  aside,
  children,
}: {
  task: { item_key: string; thumb_url?: string | null; preview?: string | null };
  to: string;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  const { modality } = useProject();
  return (
    <li className="group relative min-w-0">
      <Thumb
        item={{ ...task, modality }}
        className="aspect-[4/3] w-full rounded-md transition-[filter] group-hover:brightness-95"
      />
      <p className="mt-2 flex items-baseline gap-2 text-small">
        <Link
          to={to}
          className="min-w-0 flex-1 font-[560] after:absolute after:inset-0 after:rounded-md group-hover:underline"
        >
          <ItemName name={task.item_key} />
        </Link>
        {aside && <span className="num shrink-0">{aside}</span>}
      </p>
      {children}
    </li>
  );
}

export const PictureSkeletons = ({ n = 6 }: { n?: number }) =>
  Array.from({ length: n }, (_, i) => (
    <li key={i} aria-hidden>
      <Skeleton className="aspect-[4/3] h-auto w-full rounded-md" />
      <Skeleton className="mt-2.5 h-3.5 w-2/3" />
    </li>
  ));

export type Columns<Row> = Record<string, (row: Row) => string | number | null | undefined>;

/** Sorts rows by a column that the address names. What is not known stays at the end. */
export function useSorted<Row>(
  rows: Row[],
  by: Columns<Row>,
  fallback: Sort,
  name = "sort",
): { rows: Row[]; sort: Sort; onSort: (sort: Sort) => void } {
  const { one, set } = useAddress();
  const [column, direction] = one(name)?.split(".") ?? [];
  const sort = column && column in by ? { column, descending: direction !== "up" } : fallback;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the getters do not change
  const sorted = useMemo(() => {
    const get = by[sort.column]!;
    const factor = sort.descending ? -1 : 1;
    return rows.toSorted((a, b) => {
      const [x, y] = [get(a), get(b)];
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return typeof x === "string" ? x.localeCompare(String(y)) * factor : (x - Number(y)) * factor;
    });
  }, [rows, sort.column, sort.descending]);
  return {
    rows: sorted,
    sort,
    onSort: (s) => set({ [name]: `${s.column}.${s.descending ? "down" : "up"}` }),
  };
}

const FEW = 15;

/** The first rows of a long table inside a page, and a button for the others. */
export function useFew<Row>(rows: Row[], first = FEW): { few: Row[]; more: ReactNode } {
  const [all, setAll] = useState(false);
  // One hidden row would cost as much room as its button.
  if (all || rows.length <= first + 1) return { few: rows, more: null };
  return {
    few: rows.slice(0, first),
    more: (
      <TextButton className="mt-3 ml-3 text-small" onClick={() => setAll(true)}>
        Show all {count(rows.length)}
      </TextButton>
    ),
  };
}

/** Chooses the order of a table on a phone, where a row has no headings to press. */
export function SortBy({
  options,
  sort,
  onSort,
}: {
  options: { value: string; label: string }[];
  sort: Sort;
  onSort: (sort: Sort) => void;
}) {
  return (
    <div className="mb-1 flex items-center gap-1 sm:hidden">
      <Select
        aria-label="Order"
        size="sm"
        className="w-44"
        value={sort.column}
        onChange={(column) => onSort({ column, descending: column !== "name" })}
        options={options}
      />
      <IconButton
        icon={sort.descending ? ArrowDownWideNarrow : ArrowUpNarrowWide}
        label={sort.descending ? "Highest first" : "Lowest first"}
        onClick={() => onSort({ ...sort, descending: !sort.descending })}
      />
    </div>
  );
}

/** The color of a class, or of an answer to a question, where the label schema gives it one. */
export function useColors(): (
  id: string | null | undefined,
  questionId?: string | null,
) => string | null {
  const { label_schema: schema } = useProject();
  return useMemo(() => {
    const colors = new Map<string, string | null>();
    for (const c of [...(schema.classes ?? []), ...(schema.relations ?? [])])
      colors.set(c.id, c.color ?? null);
    for (const q of schema.questions ?? [])
      for (const o of q.options ?? []) colors.set(`${q.id}|${o.id}`, o.color ?? null);
    return (id, question) =>
      id ? (colors.get(question ? `${question}|${id}` : id) ?? null) : null;
  }, [schema]);
}

/** The editor with the labels of one side, and those of the other on top. */
export const compareLink = (e: {
  task: { id: string };
  a: Schemas["SideOut"];
  b: Schemas["SideOut"];
}): string => `/tasks/${e.task.id}?show=${e.b.assignment_id}&compare=${e.a.assignment_id}`;
