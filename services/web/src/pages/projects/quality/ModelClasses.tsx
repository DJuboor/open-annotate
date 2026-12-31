/** The scores of a model for each class, from the chosen confidence on. */
import { useMemo } from "react";
import type { Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, percent } from "@/lib/format";
import { type Column, DataTable, Swatch } from "@/ui";
import { curveOf, scoresAt } from "./confidence";
import { SortBy, useColors, useFew, useSorted } from "./shared";

type ClassScore = Schemas["ClassScore"];

export function Classes({
  classes,
  confidence,
  chosen,
}: {
  classes: ClassScore[];
  confidence: number;
  chosen: string | null;
}) {
  const { set } = useAddress();
  const colorOf = useColors();
  const scored = useMemo(
    () =>
      classes.map((c) => {
        const curve = curveOf([c]);
        return curve ? { ...c, ...scoresAt(curve, confidence) } : c;
      }),
    [classes, confidence],
  );
  const { rows, sort, onSort } = useSorted<ClassScore>(
    scored,
    {
      name: (c) => c.name,
      precision: (c) => c.precision,
      recall: (c) => c.recall,
      f1: (c) => (c.support ? c.f1 : null),
      ap: (c) => c.average_precision,
      support: (c) => c.support,
    },
    { column: "f1", descending: false },
  );
  const { few, more } = useFew(rows);
  const share = (
    id: string,
    header: string,
    get: (c: ClassScore) => number | null,
    phone?: Column<ClassScore>["phone"],
  ) =>
    ({
      id,
      header,
      width: "minmax(5rem,0.7fr)",
      align: "right",
      sortable: true,
      phone,
      cell: (c) => percent(get(c)),
    }) satisfies Column<ClassScore>;
  const columns: Column<ClassScore>[] = [
    {
      id: "name",
      header: "Class",
      width: "minmax(9rem,2fr)",
      sortable: true,
      cell: (c) => (
        <span className="flex min-w-0 items-center gap-2">
          <Swatch color={colorOf(c.class_id) ?? "var(--ink-4)"} />
          <span className="truncate">{c.name}</span>
          {c.class_id === chosen && <span className="text-ink-3">in the curve</span>}
        </span>
      ),
    },
    share("precision", "Right", (c) => c.precision),
    share("recall", "Found", (c) => c.recall),
    share("f1", "F1", (c) => c.f1, "aside"),
    share("ap", "Avg. precision", (c) => c.average_precision),
    {
      id: "support",
      header: "Final labels",
      width: "minmax(5.5rem,0.7fr)",
      align: "right",
      sortable: true,
      cell: (c) => count(c.support),
    },
  ];
  return (
    <>
      <SortBy
        sort={sort}
        onSort={onSort}
        options={columns.map((c) => ({ value: c.id, label: String(c.header) }))}
      />
      <DataTable
        label="Scores by class"
        className="-mx-3"
        rows={few}
        columns={columns}
        rowKey={(c) => c.class_id}
        rowHeight={44}
        sort={sort}
        onSort={onSort}
        onOpen={(c) => set({ class: c.class_id === chosen ? null : c.class_id })}
      />
      {more}
    </>
  );
}
