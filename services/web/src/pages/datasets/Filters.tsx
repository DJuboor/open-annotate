/** Everything a list of items can be narrowed down by, with how many items each choice has. */
import type { ReactNode } from "react";
import { useAddress } from "@/lib/address";
import { compact } from "@/lib/format";
import { useOrg } from "@/shell/me";
import {
  daysFilter,
  type Filter,
  Histogram,
  Input,
  MODALITIES,
  type Modality,
  toggled,
} from "@/ui";
import { useProjects } from "./data";
import { change, type Range, read, readFilter, type Scalar } from "./filter";
import { type Dataset, type Facets, signalOf, wordsOf } from "./words";

const STATES: Record<string, string> = {
  processing: "Being prepared",
  failed: "Could not be opened",
};

export function useFilters(dataset: Dataset, facets: Facets | undefined): Filter[] {
  const address = useAddress();
  const { one, many, set } = address;
  const org = useOrg();
  const projects = useProjects(org.id).data;
  const filter = readFilter(address);

  const project = one("project");
  const named = (id: string) => projects?.find((p) => p.id === id)?.name ?? "a project";
  const kinds = Object.entries(dataset.modalities);

  return [
    ...(kinds.length > 1 || filter.modality
      ? [
          {
            id: "kind",
            name: "Kind",
            value: filter.modality ? MODALITIES[filter.modality].name : null,
            onClear: () => set({ kind: null }),
            choices: {
              options: kinds.map(([kind, n]) => ({
                value: kind,
                text: MODALITIES[kind as Modality].name,
                note: compact(n),
              })),
              chosen: many("kind"),
              onPick: (kind: string) => set({ kind }),
            },
          },
        ]
      : []),
    ...tagFilters(facets, address),
    {
      id: "project",
      name: "Project",
      value:
        project === "none"
          ? "In none"
          : project === "any"
            ? "In any"
            : project?.startsWith("not:")
              ? `Not in ${named(project.slice(4))}`
              : project && `In ${named(project)}`,
      onClear: () => set({ project: null }),
      choices: {
        options: [
          { value: "none", text: "In no project" },
          { value: "any", text: "In any project" },
          ...(projects ?? []).flatMap((p) => [
            { value: p.id, text: `In ${p.name}` },
            { value: `not:${p.id}`, text: `Not in ${p.name}` },
          ]),
        ],
        chosen: many("project"),
        onPick: (project) => set({ project }),
      },
    },
    daysFilter({ id: "added", name: "Added" }, one("added"), (added) => set({ added })),
    {
      id: "state",
      name: "State",
      value: filter.state ? (STATES[filter.state] ?? "Ready") : null,
      onClear: () => set({ state: null }),
      choices: {
        options: Object.entries(STATES).map(([value, text]) => ({ value, text })),
        chosen: many("state"),
        onPick: (state) => set({ state }),
      },
    },
    ...metadataFilters(facets, address),
    ...(facets?.signals ?? [])
      .filter((s) => s.high > s.low || filter.signals?.[s.name])
      .map((s) =>
        rangeFilter("signal", s, signalOf(s.name).name, signalOf(s.name).format, address),
      ),
  ];
}

/** Items with some tags, and without others. */
export function tagFilters(
  facets: Pick<Facets, "tags"> | undefined,
  { many, set }: ReturnType<typeof useAddress>,
): Filter[] {
  const options =
    facets?.tags.map(([tag, n]) => ({ value: tag, text: tag, note: compact(n) })) ?? [];
  const filter = (id: "tag" | "without", name: string): Filter => ({
    id,
    name,
    value: many(id).join(", ") || null,
    onClear: () => set({ [id]: null }),
    choices: {
      options,
      chosen: many(id),
      many: true,
      onPick: (tag) => set({ [id]: (now) => toggled(now, tag) }),
      empty: "No item has a tag yet",
    },
  });
  return [filter("tag", "Tag"), filter("without", "Without tag")];
}

/** A filter for each field of the metadata: values to choose from, or a range of numbers. */
export function metadataFilters(
  facets: Pick<Facets, "metadata" | "numbers"> | undefined,
  address: ReturnType<typeof useAddress>,
): Filter[] {
  const metadata = read<Scalar[]>(address.many("is"));
  return [
    ...(facets?.metadata ?? []).map(({ field, values }): Filter => {
      const chosen = metadata[field] ?? [];
      const written = chosen.map((v) => JSON.stringify(v));
      const options = values.map(([value, n]) => ({
        value: JSON.stringify(value),
        text: wordsOf(value) || "Empty",
        note: compact(n),
      }));
      const pick = (value: string) => {
        const next = toggled(written, value).map((v) => JSON.parse(v));
        address.set({ is: change(field, next) });
      };
      return {
        id: `is:${field}`,
        name: field,
        value: chosen.map((v) => wordsOf(v)).join(" or ") || null,
        onClear: () => address.set({ is: change(field, null) }),
        choices: {
          options,
          chosen: written,
          many: true,
          onPick: pick,
          placeholder: values.length ? "Search" : "Type a value",
          empty: values.length ? undefined : "Nearly every item has another value here",
          onCreate: (text) => pick(JSON.stringify(text)),
        },
      };
    }),
    ...(facets?.numbers ?? []).map((f) =>
      rangeFilter("range", f, f.name, (v) => wordsOf(round(v)), address),
    ),
  ];
}

function rangeFilter(
  kind: "range" | "signal",
  facet: Facets["signals"][number],
  name: string,
  format: (value: number) => string,
  { many, set }: ReturnType<typeof useAddress>,
): Filter {
  const chosen = read<Range>(many(kind))[facet.name] ?? null;
  return {
    id: `${kind}:${facet.name}`,
    name,
    value: chosen && rangeInWords(chosen, format),
    onClear: () => set({ [kind]: change(facet.name, null) }),
    edit: () => (
      <RangeForm
        facet={facet}
        name={name}
        format={format}
        chosen={chosen}
        onChange={(next) =>
          set({
            [kind]: (now) =>
              change(facet.name, next(read<Range>(now)[facet.name] ?? [null, null]))(now),
          })
        }
      />
    ),
  };
}

const round = (value: number) => Number(value.toPrecision(4));

function rangeInWords([low, high]: Range, format: (v: number) => string): string {
  if (low === null) return high === null ? "" : `up to ${format(high)}`;
  if (low === high) return format(low);
  return high === null ? `${format(low)} or more` : `${format(low)} to ${format(high)}`;
}

function RangeForm({
  facet,
  name,
  format,
  chosen,
  onChange,
}: {
  facet: Facets["signals"][number];
  name: string;
  format: (value: number) => string;
  chosen: Range | null;
  /** Gets what the range becomes of the one there is by then: people type fast. */
  onChange: (become: (now: Range) => Range | null) => void;
}) {
  const { low, high, histogram } = facet;
  const step = (high - low) / histogram.length;
  const bins = histogram.map((count, i) => ({
    from: low + i * step,
    to: i === histogram.length - 1 ? high : low + (i + 1) * step,
    count,
  }));
  const end = (index: 0 | 1, label: string): ReactNode => (
    <Input
      size="sm"
      type="number"
      step="any"
      aria-label={label}
      placeholder="No limit"
      key={`${label}${chosen?.[index] ?? ""}`}
      defaultValue={chosen?.[index] == null ? "" : round(chosen[index])}
      onBlur={(e) => {
        const typed = e.target.value === "" ? null : Number(e.target.value);
        if (typed === (chosen?.[index] == null ? null : round(chosen[index]!))) return;
        onChange(([lowest, highest]) => {
          const next: Range = index ? [lowest, typed] : [typed, highest];
          return next.every((v) => v === null) ? null : next;
        });
      }}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
    />
  );
  return (
    <div className="space-y-3 p-3">
      {high > low && (
        <Histogram
          bins={bins}
          label={name}
          format={format}
          range={chosen && [chosen[0] ?? low, chosen[1] ?? high]}
          onRange={(r) =>
            onChange(() => r && [r[0] <= low ? null : r[0], r[1] >= high ? null : r[1]])
          }
          height={64}
        />
      )}
      <div className="flex items-center gap-2 text-ink-3 text-small">
        {end(0, "Lowest")} to {end(1, "Highest")}
      </div>
    </div>
  );
}
