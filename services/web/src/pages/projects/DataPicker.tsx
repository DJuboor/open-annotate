import { useQuery } from "@tanstack/react-query";
/** Choosing what to label: a dataset by its pictures, a part of it, or a random sample. */
import { ImagePlus } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { type Arrival, useArrivals } from "@/pages/datasets/add/intake";
import { FileButtons } from "@/pages/datasets/add/pick";
import { countItems } from "@/pages/datasets/data";
import { shareOf, useUploads } from "@/pages/datasets/uploads";
import { hasText, kindsIn, othersOutside, searchIn } from "@/pages/datasets/words";
import { useOrg } from "@/shell/me";
import {
  Button,
  ButtonLink,
  Cover,
  Dialog,
  Empty,
  type Filter,
  FilterBar,
  type FoundFile,
  Histogram,
  MODALITIES,
  type Modality,
  Popover,
  SearchInput,
  Segmented,
  Select,
  Spinner,
  Thumb,
  toggled,
} from "@/ui";
import { PictureChoices, PictureTile } from "../steps";
import { othersInWords, withoutOthers } from "./carried";
import { eachOf, spreadInWords } from "./evenly";
import { Amount } from "./parts";
import { items } from "./workflow";

type ItemFilter = Schemas["ItemFilter"];
type Dataset = Schemas["DatasetOut"];

export interface Chosen {
  datasetId: string;
  modality: Modality;
  filter: ItemFilter;
  /** How many to take at random; null takes everything. */
  sample: number | null;
  /** Of what to take the same number, such as tag or metadata:weather. Without it, just random. */
  evenly?: string | null;
}

/** The kind of data most items of a dataset have. */
export const mainKind = (dataset: Dataset): Modality | undefined =>
  (Object.entries(dataset.modalities) as [Modality, number][]).sort((a, b) => b[1] - a[1])[0]?.[0];

/** Datasets with something to label, the newest first, also those whose files are on their way. */
export function useUsable(onlyKind?: Modality) {
  const arrivals = useArrivals((s) => s.arrivals);
  const { data, error, refetch } = api.useQuery(
    "get",
    "/orgs/{org_id}/datasets",
    { params: { path: { org_id: useOrg().id } } },
    {
      // Until the first files of a new dataset have arrived and have pictures.
      refetchInterval: (q) =>
        q.state.data?.some((d) => !d.covers.length && arrivals.some((a) => a.datasetId === d.id))
          ? 2000
          : false,
    },
  );
  const arrivalOf = (id: string) => arrivals.find((a) => a.datasetId === id);
  const usable = data
    ?.filter((d) => {
      const coming = arrivalOf(d.id)?.kinds;
      return onlyKind ? d.modalities[onlyKind] || coming?.[onlyKind] : d.item_count || coming;
    })
    .toSorted((a, b) => b.created_at.localeCompare(a.created_at));
  return { datasets: usable, arrivalOf, error, refetch };
}

/** How many items of the choice can be labeled, how many of them will be, and how many are broken. */
export function useChosenCount(chosen: Chosen | null): {
  matching?: number;
  taken?: number;
  failed?: number;
} {
  const { datasetId = "", modality, filter } = chosen ?? {};
  // More arrive while files are uploaded.
  const isArriving = useUploads((s) =>
    s.uploads.some((u) => u.datasetId === datasetId && u.state !== "finished"),
  );
  const { data } = useQuery({
    queryKey: ["post", "/datasets/{dataset_id}/items/count", datasetId, { ...filter, modality }],
    queryFn: async ({ signal }) => {
      const having = (state?: "ready" | "failed") =>
        countItems(datasetId, { ...filter, modality, ...(state && { state }) }, signal);
      const [all, ready, failed] = await Promise.all([having(), having("ready"), having("failed")]);
      return { all, ready, failed };
    },
    enabled: !!chosen,
    // While the filter changes, the last count stays. It says nothing about another dataset.
    placeholderData: (before, query) => {
      const [, , id, asked] = query?.queryKey ?? [];
      const isSame = id === datasetId && (asked as ItemFilter).modality === modality;
      return isSame ? before : undefined;
    },
    // Whether a file can be opened is known only once it has been prepared.
    refetchInterval: ({ state: { data } }) =>
      isArriving || (data && data.all > data.ready + data.failed) ? 2000 : false,
  });
  const spread = useSpread(chosen);
  if (!data) return {};
  const matching = data.all - data.failed;
  const taken = chosen?.evenly ? spread?.taken : Math.min(matching, chosen?.sample ?? matching);
  return { matching, taken, failed: data.failed };
}

/** How many of each kind a choice takes, when it takes the same number of each. */
function useSpread(chosen: Chosen | null): Schemas["Spread"] | undefined {
  const { data } = api.useQuery(
    "post",
    "/datasets/{dataset_id}/items/spread",
    {
      params: { path: { dataset_id: chosen?.datasetId ?? "" } },
      body: chosen ? selectionOf(chosen) : {},
    },
    { enabled: !!chosen?.evenly, placeholderData: (before) => before },
  );
  return chosen?.evenly ? data : undefined;
}

/** Opens the files that could not be opened, each with its reason, beside the page. */
const SeeWhy = ({ datasetId, children }: { datasetId: string; children: string }) => (
  <Link
    to={`/datasets/${datasetId}?state=failed`}
    target="_blank"
    className="text-accent-ink underline-offset-3 hover:underline"
  >
    {children}
  </Link>
);

/** Why nothing of a choice can be labeled: its files cannot be opened, or none matches. */
export function NothingToLabel({ chosen, failed }: { chosen: Chosen; failed: number }) {
  const { datasetId, modality, filter } = chosen;
  const { data } = api.useQuery(
    "post",
    "/datasets/{dataset_id}/items/query",
    {
      params: { path: { dataset_id: datasetId } },
      body: { filter: { ...filter, modality, state: "failed" }, limit: 1 },
    },
    { enabled: failed === 1 },
  );
  if (!failed) {
    return (
      <p className="text-body">
        {partInWords(chosen)
          ? "No item matches. Take another part or another dataset."
          : "This dataset has nothing to label. Take another one."}
      </p>
    );
  }
  const reason = data?.items[0]?.error;
  return (
    <p className="text-pretty text-body">
      {failed === 1
        ? `This file could not be opened${reason ? `: ${reason}` : ""}.`
        : `None of the ${items(failed, modality)} could be opened.`}{" "}
      {failed > 1 && (
        <>
          <SeeWhy datasetId={datasetId}>See why in the dataset</SeeWhy>.{" "}
        </>
      )}
      Add other files or take another dataset.
    </p>
  );
}

/** The items of a choice as a project or batch wants them. */
export const selectionOf = ({
  filter,
  modality,
  sample,
  evenly = null,
}: Chosen): Schemas["ToLabel"] => ({
  filter: { ...filter, modality },
  sample,
  evenly,
});

/** Datasets as pictures to choose from. */
export function DatasetTiles({
  datasets,
  arrivalOf,
  chosen,
  onPick,
  onlyKind,
  lead,
}: {
  datasets: Dataset[];
  arrivalOf: (id: string) => Arrival | undefined;
  chosen: string | undefined;
  onPick: (dataset: Dataset) => void;
  onlyKind?: Modality;
  /** Stands before the first dataset, such as the way to add files. */
  lead?: ReactNode;
}) {
  const [words, setWords] = useState("");
  const phone = useMedia(PHONE);
  const uploads = useUploads((s) => s.uploads);
  const found = datasets.filter((d) => d.name.toLowerCase().includes(words.trim().toLowerCase()));
  return (
    <>
      {datasets.length > 8 && (
        <SearchInput
          value={words}
          onChange={setWords}
          placeholder="Search datasets"
          className="mb-5 max-sm:w-full"
        />
      )}
      <PictureChoices
        label="Datasets"
        className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] sm:gap-x-5"
      >
        {!words && lead}
        {found.map((d) => {
          const arrival = arrivalOf(d.id);
          const kind = onlyKind ?? mainKind(d) ?? arrival?.modality;
          const sending = uploads.find((u) => u.datasetId === d.id && u.state !== "finished");
          const n = (onlyKind && d.modalities[onlyKind]) || d.item_count;
          // Until then nobody knows how many scans the files are.
          const isJoining = sending?.isSorting || (!sending && !n && !!arrival?.kinds.volume);
          return (
            <PictureTile
              key={d.id}
              on={d.id === chosen}
              onPick={() => onPick(d)}
              name={d.name}
              note={
                isJoining
                  ? "Putting slices together"
                  : sending
                    ? `Uploading, ${percent(shareOf(sending))}`
                    : !n && arrival
                      ? kindsIn(arrival.kinds)
                      : kind && Object.keys(d.modalities).length === 1
                        ? items(n, kind)
                        : plural(n, "item")
              }
            >
              <Cover
                looks={arrival?.looks.length ? arrival.looks : d.covers}
                modality={kind}
                room={phone ? 1 : 3}
                className="aspect-4/3 w-full rounded-md"
              />
            </PictureTile>
          );
        })}
      </PictureChoices>
      {!found.length && <Empty title={`No dataset is called “${words.trim()}”`} />}
    </>
  );
}

/** The first tile: files that become a dataset. */
export function AddTile({
  take,
  isTaking,
}: {
  take: (files: FoundFile[]) => void;
  isTaking: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isTouch = useMedia("(pointer: coarse)");
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      className="w-64"
      trigger={
        <button type="button" disabled={isTaking} className="group min-w-0 text-left">
          <DashedTile
            icon={isTaking ? <Spinner className="size-7" /> : <ImagePlus className="size-7" />}
            name={isTaking ? "Looking at the files" : "Add files"}
            note={isTouch ? "Or take photos" : "Or drop them here"}
          />
        </button>
      }
    >
      <FileButtons
        className="flex flex-col gap-2 [&>button]:w-full"
        onFiles={(files) => {
          setOpen(false);
          take(files);
        }}
      />
      <ButtonLink to="/datasets?new=1" variant="ghost" size="sm" className="mt-2 w-full">
        From a bucket or somewhere else
      </ButtonLink>
    </Popover>
  );
}

/** What a tile looks like that makes something new. The button or link around it is the group. */
export const DashedTile = ({
  icon,
  name,
  note,
}: {
  icon: ReactNode;
  name: string;
  note: string;
}) => (
  <>
    <span className="grid aspect-4/3 w-full place-items-center rounded-md border-2 border-line-2 border-dashed text-ink-2 transition-colors group-hover:border-accent group-hover:bg-accent-soft group-hover:text-accent-ink">
      {icon}
    </span>
    <span className="mt-2.5 block truncate font-[560] text-body">{name}</span>
    <span className="block truncate text-ink-3 text-small">{note}</span>
  </>
);

/** For a dataset with several kinds of data: which one to label, because a project has one. */
export function KindSwitch({
  dataset,
  chosen,
  onChange,
}: {
  dataset: Dataset | undefined;
  chosen: Chosen;
  onChange: (chosen: Chosen) => void;
}) {
  const kinds = Object.entries(dataset?.modalities ?? {}) as [Modality, number][];
  if (kinds.length < 2) return null;
  return (
    <div className="scroll-x mt-6">
      <Segmented
        aria-label="Kind of data"
        value={chosen.modality}
        onChange={(modality) => onChange({ ...chosen, modality })}
        options={kinds.map(([kind, n]) => ({
          value: kind,
          label: `${MODALITIES[kind].name} ${count(n)}`,
        }))}
      />
    </div>
  );
}

/** What the server calls the field with the name of a series: "FLAIR", "CT". */
const SERIES = "series_name";
/** Sequences that most outlines are drawn on, where there are several. */
const USUAL = ["T1 with contrast", "CT", "T2"];

/** A question that comes up below what somebody chose. It is no use where nobody looks. */
const intoSight = (element: HTMLElement | null) => element?.scrollIntoView({ block: "nearest" });

/** The names of the series in a dataset of medical images, where there are several. */
function useSeries(chosen: Chosen | null): { name: string; n: number }[] {
  const { datasetId = "", modality } = chosen ?? {};
  const hasArrived = useUploads((s) => s.uploads.some((u) => u.datasetId === datasetId));
  const namesIn = (facets?: Schemas["Facets"]) =>
    facets?.metadata.find((f) => f.field === SERIES)?.values ?? [];
  const { data } = api.useQuery(
    "get",
    "/datasets/{dataset_id}/facets",
    { params: { path: { dataset_id: datasetId } } },
    {
      enabled: modality === "volume",
      staleTime: 60_000,
      // Scans get these names some seconds after they have arrived. Those without any never do.
      refetchInterval: ({ state }) =>
        hasArrived && !namesIn(state.data).length && state.dataUpdateCount < 60 ? 2000 : false,
    },
  );
  if (modality !== "volume") return [];
  const named = namesIn(data);
  return named.length > 1 ? named.map(([name, n]) => ({ name: String(name), n })) : [];
}

const onlySeries = (chosen: Chosen, name: string | null): Chosen => {
  const { [SERIES]: _, ...metadata } = chosen.filter.metadata ?? {};
  const only = name ? { ...metadata, [SERIES]: [name] } : metadata;
  return { ...chosen, filter: { ...chosen.filter, metadata: only } };
};

/**
 * Chooses the series that people usually label, so that the others come along beside it. New scans
 * find each other some seconds after they have arrived, and people may be at the next step by then.
 */
export function useUsualSeries(chosen: Chosen | null, onChange: (chosen: Chosen) => void): void {
  const series = useSeries(chosen);
  const asked = useRef("");
  useEffect(() => {
    if (!chosen || !series.length || asked.current === chosen.datasetId) return;
    asked.current = chosen.datasetId;
    if (chosen.filter.metadata?.[SERIES] !== undefined) return;
    const usual = USUAL.find((name) => series.some((s) => s.name === name));
    onChange(onlySeries(chosen, usual ?? series[0]!.name));
  });
}

/**
 * For scans of patients with several series: which one is labeled. The others of the patient are
 * shown beside it, and are no tasks of their own.
 */
export function SeriesSwitch({
  chosen,
  onChange,
}: {
  chosen: Chosen;
  onChange: (chosen: Chosen) => void;
}) {
  const series = useSeries(chosen);
  const picked = chosen.filter.metadata?.[SERIES];
  if (!series.length) return null;
  return (
    <fieldset
      key={chosen.datasetId}
      ref={intoSight}
      className="mt-8 scroll-mb-6 max-lg:scroll-mb-56"
    >
      <legend className="font-[640] text-title">Which scan of each patient is labeled?</legend>
      <p className="mt-1 text-ink-2 text-small">
        The others are shown beside it, at the same place. Labels can be drawn in any of them.
      </p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {[...series, { name: null, n: 0 }].map(({ name, n }) => {
          const isOn = name ? [picked].flat().includes(name) : picked === undefined;
          return (
            <button
              key={name ?? ""}
              type="button"
              aria-pressed={isOn}
              onClick={() => onChange(onlySeries(chosen, name))}
              className={cn(
                "inline-flex h-8.5 items-center gap-2 rounded-sm px-3 font-[560] text-small transition-colors pointer-coarse:h-11 pointer-coarse:px-4",
                isOn ? "bg-accent text-on-accent" : "bg-pressed text-ink hover:bg-line-2",
              )}
            >
              {name ?? "Each of them"}
              {name && <span className="num opacity-70">{count(n)}</span>}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/** What a filter says about the project stays when somebody chooses another dataset. */
export const keep = (filter?: ItemFilter): ItemFilter =>
  filter?.not_in_project ? { not_in_project: filter.not_in_project } : {};

/** Which part of a dataset is chosen, in words. Nothing when it is all of it. */
export function partInWords({ filter, sample, evenly }: Chosen): string | null {
  const { not_in_project: _, ...rest } = filter;
  const parts = [
    sample !== null && (evenly ? eachOf(evenly) : "chosen at random"),
    filter.q && `named “${filter.q}”`,
    filter.tags?.length && `tagged ${filter.tags.join(", ")}`,
    ...Object.entries(filter.metadata ?? {}).map(
      ([field, v]) => `${field === SERIES ? "" : `${field} `}${[v].flat().join(", ")}`,
    ),
    ...Object.keys(filter.signals ?? {}).map((name) => `by ${name.replaceAll("_", " ")}`),
    othersInWords(rest),
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/** What is chosen, and the way to choose less than everything. */
export function ChosenPart({
  chosen,
  dataset,
  onChange,
  showOthers = false,
}: {
  chosen: Chosen;
  dataset: Dataset;
  onChange: (chosen: Chosen) => void;
  /** Shows conditions that came along from the dataset, which have no field here. */
  showOthers?: boolean;
}) {
  const [choosing, setChoosing] = useState(false);
  const { taken, matching, failed } = useChosenCount(chosen);
  const part = partInWords(chosen);
  const { [chosen.modality]: _, ...others } = dataset.modalities;
  const outside = part ? null : othersOutside(others);
  return (
    <div className="flex items-center gap-3">
      <div className="num min-w-0 flex-1 text-body">
        <p className="truncate">
          <span className="font-[600] text-ink">
            {taken === undefined ? "Counting" : items(taken, chosen.modality)}
          </span>
          {part ? <span title={part}>, {part}</span> : ` from ${dataset.name}`}
        </p>
        {!!taken && !!failed && (
          <p className="text-ink-2">
            {count(failed)} more could not be opened.{" "}
            <SeeWhy datasetId={chosen.datasetId}>See why</SeeWhy>
          </p>
        )}
        {outside && <p className="text-ink-2">{outside}</p>}
      </div>
      {(!!matching || part) && (
        <Button size="sm" onClick={() => setChoosing(true)}>
          {part ? "Change" : "Only a part"}
        </Button>
      )}
      <Dialog
        open={choosing}
        onOpenChange={setChoosing}
        size="lg"
        title={`Which items of ${dataset.name}?`}
        footer={
          <>
            {part && (
              <Button
                variant="ghost"
                onClick={() =>
                  onChange({ ...chosen, filter: keep(chosen.filter), sample: null, evenly: null })
                }
              >
                Take all
              </Button>
            )}
            <Button variant="primary" onClick={() => setChoosing(false)}>
              {taken ? `Take ${items(taken, chosen.modality)}` : "Done"}
            </Button>
          </>
        }
      >
        <Part chosen={chosen} dataset={dataset} onChange={onChange} showOthers={showOthers} />
      </Dialog>
    </div>
  );
}

const PREVIEWS = 24;

function Part({
  chosen,
  dataset,
  onChange,
  showOthers,
}: {
  chosen: Chosen;
  dataset: Dataset;
  onChange: (chosen: Chosen) => void;
  /** Shows conditions that came along from the dataset, which have no field here. */
  showOthers: boolean;
}) {
  const { filter, sample, evenly, modality, datasetId } = chosen;
  const path = { params: { path: { dataset_id: datasetId } } };
  const { data: facets } = api.useQuery("get", "/datasets/{dataset_id}/facets", path);
  const { data: ways = [] } = api.useQuery("get", "/datasets/{dataset_id}/kinds", path);
  const { matching } = useChosenCount(chosen);
  const spread = useSpread(chosen);
  const { data: page } = api.useQuery(
    "post",
    "/datasets/{dataset_id}/items/query",
    { ...path, body: { filter: { ...filter, modality }, limit: PREVIEWS } },
    { placeholderData: (before) => before },
  );
  // "Clear all" takes several away before anything is drawn again.
  const newest = useRef(filter);
  newest.current = filter;
  const become = (filter: ItemFilter) => {
    newest.current = filter;
    onChange({ ...chosen, filter });
  };
  const change = (next: Partial<ItemFilter>) => {
    const all = Object.entries({ ...newest.current, ...next });
    become(Object.fromEntries(all.filter(([, v]) => v != null && v !== "")));
  };
  const tags = filter.tags ?? [];
  const filters: Filter[] = [];
  const others = showOthers && othersInWords(filter);
  if (others)
    filters.push({
      id: "others",
      name: "Selected",
      value: others,
      onClear: () => become(withoutOthers(newest.current)),
      edit: () => (
        <p className="max-w-72 p-3 text-ink-2 text-small">
          You chose this in the dataset. Change it there, or take it away here.
        </p>
      ),
    });
  if (facets?.tags.length)
    filters.push({
      id: "tags",
      name: "Tags",
      value: tags.length ? tags.join(", ") : null,
      onClear: () => change({ tags: [] }),
      choices: {
        options: facets.tags.map(([tag, n]) => ({ value: tag, text: tag, note: count(n) })),
        chosen: tags,
        many: true,
        onPick: (tag) => change({ tags: toggled(tags, tag) }),
      },
    });
  for (const { field, values } of facets?.metadata ?? []) {
    const value = filter.metadata?.[field];
    const set = (v?: string | number | boolean) => {
      const { [field]: _, ...others } = newest.current.metadata ?? {};
      change({ metadata: v === undefined ? others : { ...others, [field]: v } });
    };
    filters.push({
      id: `metadata-${field}`,
      name: field,
      value: value === undefined ? null : [value].flat().join(", "),
      onClear: () => set(),
      choices: {
        options: values.map(([v, n]) => ({ value: String(v), text: String(v), note: count(n) })),
        chosen: value === undefined ? [] : [String(value)],
        onPick: (text) => set(values.find(([v]) => String(v) === text)?.[0]),
      },
    });
  }
  for (const { name, low, high, histogram } of facets?.signals ?? []) {
    if (!(high > low)) continue;
    const range = filter.signals?.[name];
    const step = (high - low) / histogram.length;
    const shown = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
    const set = (v: [number, number] | null) => {
      const { [name]: _, ...others } = newest.current.signals ?? {};
      change({ signals: v ? { ...others, [name]: v } : others });
    };
    filters.push({
      id: `signal-${name}`,
      name: name.replaceAll("_", " "),
      value: range ? `${shown.format(range[0] ?? low)} to ${shown.format(range[1] ?? high)}` : null,
      onClear: () => set(null),
      edit: () => (
        <div className="p-3">
          <Histogram
            label={name}
            format={(v) => shown.format(v)}
            bins={histogram.map((n, i) => ({
              from: low + i * step,
              to: low + (i + 1) * step,
              count: n,
            }))}
            range={range ? [range[0] ?? low, range[1] ?? high] : null}
            onRange={set}
          />
          <p className="mt-2 text-caption text-ink-3">Drag over the part that you want.</p>
        </div>
      ),
    });
  }
  return (
    <div className="space-y-4 pb-2">
      <FilterBar filters={filters}>
        <SearchInput
          value={filter.q ?? ""}
          onChange={(q) => change({ q })}
          placeholder={searchIn(hasText(dataset))}
        />
      </FilterBar>
      <div
        className={cn("grid grid-cols-4 gap-1.5 sm:grid-cols-8", matching === 0 && "hidden")}
        aria-hidden
      >
        {page?.items.map((item) => (
          <Thumb key={item.id} item={item} className="aspect-4/3 w-full" />
        ))}
      </div>
      <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2 text-small">
        <span className="num text-ink-2">
          {matching === undefined ? "Counting…" : `${count(matching)} match`}
        </span>
        {!!matching && matching > 1 && (
          <>
            <Segmented
              aria-label="How many"
              value={sample === null ? "all" : evenly ? "evenly" : "sample"}
              onChange={(v) =>
                onChange({
                  ...chosen,
                  sample: v === "all" ? null : (sample ?? Math.min(100, matching)),
                  evenly: v === "evenly" ? ways[0]!.evenly : null,
                })
              }
              options={[
                { value: "all", label: "All" },
                { value: "sample", label: "Random sample" },
                ...(ways.length
                  ? [{ value: "evenly" as const, label: "The same number of each" }]
                  : []),
              ]}
            />
            {evenly && (
              <Select
                aria-label="The same number of each"
                className="w-auto"
                value={evenly}
                onChange={(evenly) => onChange({ ...chosen, evenly })}
                options={ways.map((w) => ({ value: w.evenly, label: w.name }))}
              />
            )}
            {sample !== null && (
              <Amount
                live
                aria-label="Size of the sample"
                value={sample}
                min={1}
                max={10_000_000}
                onChange={(n) => onChange({ ...chosen, sample: n })}
              />
            )}
            {evenly && spread && (
              <p className="num basis-full text-pretty text-body" role="status">
                {spreadInWords(spread, evenly)}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
