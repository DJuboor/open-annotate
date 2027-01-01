/** Files from somebody's computer or phone: what would happen to them, and then sending them. */
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { useAddress } from "@/lib/address";
import { bytes, count, plural } from "@/lib/format";
import {
  Button,
  Checkbox,
  Field,
  type FoundFile,
  type ItemLook,
  LoadError,
  MODALITIES,
  type Modality,
  MultiCombobox,
  TextButton,
  Thumb,
} from "@/ui";
import { useFacets } from "../data";
import { EDF, PatientNote } from "../Patient";
import { UploadPanel } from "../UploadTray";
import { type Outgoing, startUpload, useUploads } from "../uploads";
import { kindsIn } from "../words";
import type { WayProps } from "./AddData";
import { type Archives, asOne, onlyPacked, opened } from "./archives";
import {
  bundled,
  check,
  isList as isListOfTexts,
  leftOut,
  looksOf,
  sortOut,
  tablesIn,
} from "./check";
import { areExported, labelsAmong, withLabels } from "./labels";
import { asSeries, RateField } from "./Measured";
import { OtherTables } from "./OtherTables";
import { FileButtons } from "./pick";
import { Looking } from "./Result";
import { partTables } from "./tables";
import { useMoveIn } from "./useIntake";

/** What was dropped or chosen, until somebody decides about it. */
export const useDropped = create<{
  datasetId: string | null;
  files: FoundFile[];
  /** What somebody said they are: one recording each, lists of items, or one item each. */
  as: "series" | "rows" | "whole" | null;
  drop: (datasetId: string, files: FoundFile[], as?: "series" | "rows" | "whole") => void;
}>()((set) => ({
  datasetId: null,
  files: [],
  as: null,
  drop: (datasetId, files, as) => set({ datasetId, files, as: as ?? null }),
}));

const PICTURES = 8;
const NONE: Outgoing[] = [];

export function FromFiles({ dataset, onWay }: WayProps) {
  const { set } = useAddress();
  const dropped = useDropped();
  const files = dropped.datasetId === dataset.id ? dropped.files : [];
  const uploads = useUploads((s) => s.uploads).filter((u) => u.datasetId === dataset.id);
  return (
    <div className="space-y-5">
      {uploads.map((u) => (
        <UploadPanel key={u.id} upload={u} onDone={() => set({ add: null }, { push: true })} />
      ))}
      {files.length > 0 && dropped.as !== "rows" ? (
        <Checked
          key={files[0]!.path + files.length}
          dataset={dataset}
          files={files}
          onWay={onWay}
        />
      ) : (
        <section className="flex flex-col items-center rounded-lg border-2 border-line-2 border-dashed px-5 py-10 text-center sm:py-14">
          <h2 className="font-[640] text-title max-sm:text-heading pointer-coarse:hidden">
            Drop files or folders here
          </h2>
          <p className="mt-2 max-w-[48ch] text-pretty text-body text-ink-2">
            Images, videos, recordings, measurements over time, texts, Word files, mails, web pages,
            tables, PDFs, point clouds and scans in DICOM or NIfTI. Folders stay part of the names,
            so that items can be found by them.
          </p>
          <FileButtons
            primary={!uploads.length}
            onFiles={(found) => dropped.drop(dataset.id, found)}
            className="mt-6 flex flex-wrap justify-center gap-2 max-sm:w-full max-sm:flex-col"
          />
        </section>
      )}
    </div>
  );
}

/** The first files as pictures, for as long as they are on the page. */
function useLooks(files: FoundFile[]): ItemLook[] {
  const [looks, setLooks] = useState<ItemLook[]>([]);
  useEffect(() => {
    const made = looksOf(files, PICTURES);
    setLooks(made);
    return () => {
      for (const { thumb_url } of made) URL.revokeObjectURL(thumb_url!);
    };
  }, [files]);
  return looks;
}

function Checked({ dataset, files: dropped, onWay }: WayProps & { files: FoundFile[] }) {
  const { set } = useAddress();
  const { drop, as } = useDropped();
  const moveIn = useMoveIn();
  const tags = useFacets(dataset.id).data?.tags ?? [];
  const [chosenTags, setTags] = useState<string[]>([]);
  const [again, setAgain] = useState(false);
  const [rate, setRate] = useState("");
  const { data, error, refetch } = useQuery({
    queryKey: [
      "upload-check",
      dataset.id,
      as,
      dropped.length,
      dropped[0]?.path,
      dropped[0]?.file.size,
    ],
    queryFn: async () => {
      const given = await opened(dropped);
      const beside = await labelsAmong(given);
      // No list of items either, like the JSON of spaCy, which can also have a list in each line.
      const only = given.filter((f) => /\.jsonl?$/i.test(f.path));
      const are = await Promise.all(
        only.map(async (f) => {
          const isOwn = /\.json$/i.test(f.path) || /^\s*\[/.test(await f.file.slice(0, 64).text());
          return !beside.length && isOwn && areExported([f]);
        }),
      );
      const labels = beside.length ? beside : only.filter((_, i) => are[i]);
      const files = await bundled(given.filter((f) => !labels.includes(f)));
      const place = { dataset_id: dataset.id };
      const verdicts = await check(files, place);
      const sorted = sortOut(files, verdicts);
      const packed = await onlyPacked(sorted, place);
      const { about } =
        packed && "about" in packed ? packed : await partTables(tablesIn(sorted), files);
      // One file with many items in it. People look at what these become before they are added.
      const list = as !== "whole" && (await isListOfTexts(files)) ? files[0]! : null;
      const table = packed && "table" in packed ? packed.table : list;
      const inside: Archives | null = packed && "archives" in packed ? packed : null;
      return { labels, files, verdicts, about, table, inside };
    },
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const sorted = useMemo(() => {
    const { files = [], verdicts = [] } = data ?? {};
    // Somebody said that a table is a recording, though it does not look like one.
    const known = verdicts.map((v) =>
      as === "series" && v.verdict === "unsupported"
        ? { verdict: "new" as const, modality: "series" as const, has_time: false }
        : v,
    );
    return sortOut(files, known);
  }, [data, as]);
  const { by, measured, hasTime } = sorted;
  const { table, inside } = data ?? {};
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when it turns out to be a list
  useEffect(() => {
    if (!table) return;
    drop(dataset.id, [table], "rows");
    onWay("table");
  }, [table]);
  const archives = inside?.archives ?? NONE;
  const sent = useMemo(
    () => [...by.new, ...by.changed, ...(again ? by.same : []), ...archives],
    [by, again, archives],
  );
  const looks = useLooks(inside?.looks ?? sent);
  if (error) return <LoadError error={error} retry={refetch} />;
  if (!data || table) return <Looking>Looking at {plural(dropped.length, "file")}</Looking>;
  const kinds = inside?.kinds ?? sorted.kinds;
  const hasEdf = inside?.hasEdf ?? sent.some((f) => EDF.test(f.path));
  const number = sent.reduce((sum, f) => sum + (f.holds ?? 1), 0);
  const size = sent.reduce((sum, f) => sum + f.file.size, 0);
  const paths = new Set([...data.about, ...archives].map((f) => f.path));
  const tables = tablesIn(sorted).filter((f) => !paths.has(f.path));
  const known = tags.map(([tag]) => tag);
  const notes: ReactNode[] = [
    measured.length > 0 && (
      <>
        {measured.length === 1
          ? `${measured[0]!.path} is one recording with a row for each moment.`
          : `Each of the ${count(measured.length)} tables is one recording with a row for each moment.`}{" "}
        <TextButton
          onClick={async () => {
            drop(dataset.id, [await asOne(measured)], "rows");
            onWay("table");
          }}
        >
          Import rows as items instead
        </TextButton>
      </>
    ),
    !!kinds.volume &&
      "Every series becomes one item. Names of patients, their numbers, dates and hospitals are taken out before anything is stored.",
    hasEdf && <PatientNote dataset={dataset} />,
    by.changed.length > 0 &&
      `${plural(by.changed.length, "file has", "files have")} the name of an item but another size, and will replace it. Labels stay.`,
    data.labels.length > 0 && (
      <>
        {withLabels(data.labels)}.{" "}
        {moveIn && (
          <TextButton
            onClick={() => {
              drop(dataset.id, []);
              moveIn(dropped);
            }}
          >
            Make a project with these files and their labels
          </TextButton>
        )}
      </>
    ),
    ...[...leftOut(sorted), ...(inside?.left ?? [])].map((text) => `${text}.`),
    tables.length + data.about.length > 0 && (
      <OtherTables
        tables={tables}
        about={data.about}
        onOpen={(table) => {
          drop(dataset.id, [table], "rows");
          onWay("table");
        }}
      />
    ),
  ].filter(Boolean);
  return (
    <section className="animate-rise">
      <Understood
        title={
          sent.length
            ? foundIn(kinds) || plural(number, "file")
            : by.same.length
              ? "All of these files are here already"
              : "Nothing here can be labeled"
        }
        note={
          sent.length > 0 &&
          (kinds.volume ? `${plural(sent.length, "file")}, ${bytes(size)}` : bytes(size))
        }
        looks={looks}
        more={number - looks.length}
      />
      {notes.length > 0 && (
        <ul className="num mt-4 space-y-1.5 text-body text-ink-2">
          {notes.map((note, i) => (
            <li key={i}>{note}</li>
          ))}
        </ul>
      )}
      {by.same.length > 0 && (
        <Checkbox className="mt-4" checked={again} onChange={setAgain}>
          Also send the {plural(by.same.length, "file")} that {by.same.length === 1 ? "is" : "are"}{" "}
          here already
        </Checkbox>
      )}
      {measured.length > 0 && !hasTime && (
        <RateField value={rate} onChange={setRate} className="mt-6 max-w-md" />
      )}
      {sent.length > 0 && (
        <Field label="Tag them" optional className="mt-6 max-w-sm">
          <MultiCombobox
            value={chosenTags}
            onChange={setTags}
            placeholder="No tag"
            empty="Type the name of a new tag"
            onCreate={(tag) => setTags([...chosenTags, tag])}
            prefersNew
            options={[...new Set([...known, ...chosenTags])].map((t) => ({ value: t, text: t }))}
          />
        </Field>
      )}
      <div className="mt-7 flex gap-2 max-sm:flex-col">
        <Button
          size="lg"
          variant="primary"
          disabled={!sent.length}
          onClick={() => {
            const isMeasured = new Set(measured);
            const [tables, others] = [
              sent.filter((f) => isMeasured.has(f)),
              sent.filter((f) => !isMeasured.has(f)),
            ];
            const all = [...others, ...asSeries(tables, hasTime ? "" : rate)];
            startUpload(dataset, all, chosenTags, data.about);
            drop(dataset.id, []);
            set({ add: "files" }); // an empty dataset shows this page without its address
          }}
        >
          Upload {count(sent.length)} {sent.length === 1 ? "file" : "files"}
        </Button>
        <Button size="lg" variant="ghost" onClick={() => drop(dataset.id, [])}>
          Choose others
        </Button>
      </div>
    </section>
  );
}

/** How many medical images there are is only known once their files are sorted. */
function foundIn({ volume, ...others }: Partial<Record<Modality, number>>): string {
  return [volume && MODALITIES.volume.name, kindsIn(others)].filter(Boolean).join(", ");
}

/** What was found, large, with pictures of the first ones. */
function Understood({
  title,
  note,
  looks,
  more = 0,
}: {
  title: ReactNode;
  note?: ReactNode;
  looks: Pick<ItemLook, "modality" | "thumb_url" | "preview">[];
  /** How many there are besides those that are shown. */
  more?: number;
}) {
  return (
    <>
      <h2 className="num font-[640] text-title">
        {title}
        {note && <span className="ml-3 font-[540] text-heading text-ink-3">{note}</span>}
      </h2>
      {looks.length > 0 && (
        <div className="mt-4 grid grid-cols-4 gap-2 sm:grid-cols-8">
          {looks.map((look, i) => (
            <span key={look.thumb_url ?? i} className="relative">
              <Thumb item={look} className="aspect-square w-full rounded-sm" />
              {i === looks.length - 1 && more > 0 && (
                <span className="num absolute inset-0 grid place-items-center rounded-sm bg-ground/75 font-[640] text-body text-ink">
                  +{count(more)}
                </span>
              )}
            </span>
          ))}
        </div>
      )}
    </>
  );
}
