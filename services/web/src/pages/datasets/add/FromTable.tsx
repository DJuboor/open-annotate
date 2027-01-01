/** Files that hold many items: tables with a row for each, archives, and exported traces. */
import { useQuery } from "@tanstack/react-query";
import { FileUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { http, refresh, type Schemas } from "@/api/client";
import { put, sentAs } from "@/api/storage";
import { percent, plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import {
  Button,
  Checkbox,
  chooseFiles,
  type FoundFile,
  LoadError,
  Notice,
  TextButton,
  toastError,
} from "@/ui";
import { itemsOf, kindsIn } from "../words";
import { Intro, type WayProps } from "./AddData";
import { Columns } from "./Columns";
import { mostOf, nameOfFiles, SHEET } from "./check";
import { Episodes, episodesIn, importEpisodes } from "./Episodes";
import { useDropped } from "./FromFiles";
import { arrive, begin, makeDataset, type Tables } from "./intake";
import { LabelsToo } from "./LabelsToo";
import { areExported } from "./labels";
import { NewFromMeasured } from "./Measured";
import {
  Examples,
  type Import,
  type ImportPreview,
  ImportResult,
  Looking,
  look,
  type Place,
  Problems,
  type Report,
  repeatsOf,
  useImport,
} from "./Result";

const KINDS = {
  table: {
    title: "A table or archive",
    about:
      "Each row of an Excel, CSV, JSON lines or Parquet file becomes an item: a text, a chat, responses to compare, or a file at an address. Each file in a ZIP becomes one too.",
    accept: ".xlsx,.xls,.xlsb,.ods,.csv,.tsv,.jsonl,.ndjson,.json,.parquet,.zip,.gz,.tgz,.tar",
    unit: "Row",
  },
  traces: {
    title: "Agent traces",
    about:
      "Each trace becomes a chat with its steps and tool calls. Export them from LangSmith, Langfuse or an OpenTelemetry collector, or take a log of OpenAI or Anthropic requests.",
    accept: ".json,.jsonl,.ndjson,.gz",
    unit: "Trace",
  },
};

/** Puts a file into storage, and returns where it is. */
async function send(
  at: Place,
  { file, path }: FoundFile,
  onProgress: (share: number) => void,
): Promise<string> {
  const body = { files: [{ name: path, size: file.size }] };
  const { data } =
    "dataset_id" in at
      ? await http.POST("/datasets/{dataset_id}/uploads", { params: { path: at }, body })
      : await http.POST("/orgs/{org_id}/uploads", { params: { path: at }, body });
  const target = data![0]!;
  await put(target, file, { onProgress: (sent) => onProgress(sent / file.size) });
  sentAs.set(file, target.uri);
  return target.uri;
}

/** Whether a column gives the addresses of files. */
const isAddress = ({ becomes }: ImportPreview["columns"][number]) =>
  ["url", "image", "audio", "video", "document"].includes(becomes);

export function FromTable({ dataset, kind, onWay }: WayProps & { kind: keyof typeof KINDS }) {
  const { title, about, unit } = KINDS[kind];
  const dropped = useDropped();
  const given =
    kind === "table" && dropped.datasetId === dataset.id && dropped.as === "rows"
      ? dropped.files[0]
      : undefined;
  const importing = useImport();
  const [file, setFile] = useState<FoundFile | null>(null);
  if (importing.job)
    return (
      <ImportResult job={importing.job} unit={unit} onAgain={importing.again}>
        {file && <LabelsToo dataset={dataset} file={file} />}
      </ImportResult>
    );
  return (
    <div>
      <Intro title={title}>{about}</Intro>
      <Inside
        at={{ dataset_id: dataset.id }}
        kind={kind}
        given={given}
        onTaken={() => dropped.drop(dataset.id, [])}
        isStarting={importing.isStarting}
        onImport={(wanted, _, file) => {
          setFile(file);
          void importing.start(dataset.id, wanted);
        }}
        onMeasured={(file) => {
          dropped.drop(dataset.id, [file], "series");
          onWay("files");
        }}
        onWhole={(file) => {
          dropped.drop(dataset.id, [file], "whole");
          onWay("files");
        }}
        onSeveral={(files) => {
          dropped.drop(dataset.id, files);
          onWay("files");
        }}
      />
    </div>
  );
}

interface NewProps {
  onDataset: (datasetId: string) => void;
  onCancel: () => void;
}

/** Makes a dataset from tables or an archive. There is none before somebody brings the items in. */
export function NewFromTable({ tables, ...props }: NewProps & { tables: Tables }) {
  const org = useOrg();
  const [as, setAs] = useState<Tables>(tables);
  if (as.measured)
    return (
      <NewFromMeasured
        files={as.files}
        hasTime={as.measured.hasTime}
        onRows={() => setAs({ files: as.files })}
        {...props}
      />
    );
  return (
    <NewFromRows
      table={as.files[0]!}
      onMeasured={(file) =>
        setAs({ files: [file], measured: tables.measured ?? { hasTime: false } })
      }
      onWhole={(file) =>
        begin(org.id, [file], { modality: "text" }).then(props.onDataset, toastError)
      }
      {...props}
    />
  );
}

function NewFromRows({
  table,
  onDataset,
  onCancel,
  onMeasured,
  onWhole,
}: NewProps & {
  table: FoundFile;
  onMeasured: (file: FoundFile) => void;
  onWhole: (file: FoundFile) => void;
}) {
  const org = useOrg();
  const made = useRef<{ dataset: Schemas["DatasetOut"]; preview: ImportPreview }>(null);
  const [isMaking, setMaking] = useState(false);
  const importing = useImport(async (job) => {
    const { dataset, preview } = made.current!;
    const { kinds } = preview;
    const { created, repeated, failed } = (job.result ?? {}) as Report;
    if (!created) {
      const params = { path: { dataset_id: dataset.id }, query: { confirm: dataset.name } };
      await http.DELETE("/datasets/{dataset_id}", { params }).catch(toastError);
      await refresh("/orgs/{org_id}/datasets");
      return;
    }
    await refresh("/orgs/{org_id}/datasets");
    const left = [
      ...(repeated ? [repeatsOf(repeated)] : []),
      ...(failed ? [`${plural(failed, "row")} could not be used`] : []),
    ];
    const labels = (await areExported([table])) ? [table] : [];
    arrive({
      datasetId: dataset.id,
      kinds,
      modality: mostOf(kinds)!,
      looks: [],
      left,
      labels,
      hasClasses: preview.columns.some((c) => c.becomes === "tags"),
    });
    onDataset(dataset.id);
  });
  const start = async (wanted: Import, preview: ImportPreview) => {
    setMaking(true);
    try {
      const dataset = await makeDataset(org.id, nameOfFiles([table], "", ""));
      made.current = { dataset, preview };
      await importing.start(dataset.id, wanted);
    } catch (error) {
      toastError(error);
    }
    setMaking(false);
  };
  const { job } = importing;
  if (job && (job.result as Report | null)?.created) return <Looking>Everything is there</Looking>;
  if (job) return <ImportResult job={job} onAgain={onCancel} />;
  return (
    <Inside
      at={{ org_id: org.id }}
      kind="table"
      given={table}
      isStarting={isMaking}
      onImport={start}
      onCancel={onCancel}
      onMeasured={onMeasured}
      onWhole={onWhole}
    />
  );
}

/** Looks into a file, and lets people say what its columns become before anything is added. */
function Inside({
  at,
  kind,
  given,
  onTaken,
  isStarting,
  onImport,
  onCancel,
  onMeasured,
  onWhole,
  onSeveral,
}: {
  at: Place;
  kind: keyof typeof KINDS;
  /** A file that was dropped or chosen already. */
  given: FoundFile | undefined;
  onTaken?: () => void;
  isStarting: boolean;
  onImport: (wanted: Import, preview: ImportPreview, file: FoundFile) => void;
  /** Without it, people choose another file here. */
  onCancel?: () => void;
  /** Says that the table is one recording with a row for each moment, and no list. */
  onMeasured: (file: FoundFile) => void;
  /** Says that the lines of a file are one text. */
  onWhole: (file: FoundFile) => void;
  /** Gets files when more than one was chosen here. */
  onSeveral?: (files: FoundFile[]) => void;
}) {
  const { accept, unit } = KINDS[kind];
  const [sent, setSent] = useState<{ name: string; uri: string } | null>(null);
  const [share, setShare] = useState<number | null>(null);
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [firstRow, setFirstRow] = useState<ImportPreview["first_row"]>(null);
  const [rowsAre, setRowsAre] = useState<ImportPreview["rows_are"] | null>(null);
  const [episodes, setEpisodes] = useState<string | null>(null);

  const take = async (found: FoundFile | undefined) => {
    if (!found) return;
    chosen.current = found;
    setShare(0);
    setColumns({});
    setFirstRow(null);
    setRowsAre(null);
    setEpisodes(null);
    try {
      const uri = await send(at, found, setShare);
      setSent({ name: found.title ?? found.path, uri });
    } catch (error) {
      toastError(error);
    }
    setShare(null);
  };
  const taken = useRef<FoundFile>(undefined);
  const chosen = useRef<FoundFile>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a file is taken once, when it is given
  useEffect(() => {
    if (!given || taken.current === given) return;
    taken.current = given;
    onTaken?.();
    void take(given);
  }, [given]);
  const wanted: Import | null =
    sent &&
    (kind === "traces"
      ? { source: "traces", uri: sent.uri, format: "auto" }
      : {
          source: "file",
          uri: sent.uri,
          format: "auto",
          columns,
          first_row: firstRow,
          rows_are: rowsAre,
        });
  const {
    data: preview,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ["import-preview", at, wanted],
    queryFn: ({ signal }) => look(at, wanted!, signal),
    enabled: !!wanted,
    placeholderData: (before) => before,
    staleTime: Number.POSITIVE_INFINITY,
  });
  // With columns there is still something to choose that can make items of its rows.
  const canImport = !!preview && (preview.count > 0 || preview.columns.length > 0);
  const isAbout = preview?.rows_are === "descriptions";
  const robots = preview?.episodes ?? null;
  const some = robots === null ? null : episodesIn(episodes, robots);
  const missing = preview?.missing ?? 0;
  // A file of text in which nothing stands between cells.
  const isLines = !!preview?.count && !preview.columns.length && /\.txt$/i.test(sent?.name ?? "");
  return (
    <div>
      {share !== null ? (
        <Looking>Sending the file, {percent(share)}</Looking>
      ) : !sent ? (
        <Button
          size="lg"
          variant="primary"
          icon={FileUp}
          onClick={async () => {
            const files = await chooseFiles({ accept, multiple: !!onSeveral });
            if (files.length > 1 && onSeveral) onSeveral(files);
            else void take(files[0]);
          }}
        >
          Choose a file
        </Button>
      ) : error ? (
        <LoadError error={error} retry={refetch} />
      ) : !preview ? (
        <Looking>Reading the first rows of {sent.name}</Looking>
      ) : (
        <div className="space-y-5">
          {robots !== null && <Episodes all={robots} typed={episodes} onChange={setEpisodes} />}
          <div className={robots === null ? undefined : "hidden"}>
            <h3 className="num font-[620] text-heading">
              {preview.count === 0
                ? sent.name
                : isAbout
                  ? `About ${kindsIn(preview.kinds)} that ${preview.count === 1 ? "is" : "are"} here`
                  : preview.more
                    ? "This is how it begins"
                    : kindsIn(preview.kinds)}
            </h3>
            <p className="text-pretty text-body text-ink-2">
              {isAbout
                ? `${sent.name} adds no items. ${preview.more ? "This is how it begins. " : ""}`
                : preview.count > 0 && `in ${sent.name}. `}
              {missing > 0 &&
                `${plural(missing, "row is", "rows are")} about something that is not in this dataset. `}
              {preview.repeated > 0 && `${repeatsOf(preview.repeated, unit.toLowerCase())}. `}
              {isLines && (
                <TextButton onClick={() => onWhole(chosen.current!)}>This is one text</TextButton>
              )}
              {kind === "table" && !preview.count && SHEET.test(sent.name) && (
                <TextButton onClick={() => onMeasured(chosen.current!)}>
                  These are measurements over time
                </TextButton>
              )}
            </p>
          </div>
          {preview.problem && (
            <Notice
              tone={preview.columns.length ? "info" : "bad"}
              title={
                preview.columns.some(isAddress)
                  ? "The files are not here"
                  : preview.columns.length
                    ? "Which column should people label?"
                    : "Nothing found in it"
              }
            >
              {preview.columns.length && !preview.columns.some(isAddress)
                ? "Choose below what each one becomes."
                : preview.problem}
            </Notice>
          )}
          <Examples preview={preview} />
          {preview.first_row && (
            <Checkbox
              checked={preview.first_row === "names"}
              onChange={(on) => {
                setColumns({});
                setFirstRow(on ? "names" : "data");
              }}
            >
              The first row names the columns
            </Checkbox>
          )}
          {(isAbout || rowsAre) && (
            <Checkbox
              checked={isAbout}
              onChange={(on) => {
                setColumns({});
                setRowsAre(on ? "descriptions" : "items");
              }}
            >
              Each row describes an item that is here
            </Checkbox>
          )}
          {preview.columns.length > 0 && <Columns preview={preview} onChange={setColumns} />}
          <Problems
            errors={preview.count ? preview.errors : []}
            failed={preview.failed}
            unit={unit}
            notes={preview.notes}
          />
          <div className="flex gap-2 max-sm:flex-col">
            {canImport && (
              <Button
                size="lg"
                variant="primary"
                disabled={!preview.count || isFetching || some === 0}
                loading={isStarting}
                onClick={() => {
                  // What people have seen is what is imported.
                  const seen =
                    wanted!.source === "file"
                      ? {
                          ...wanted!,
                          first_row: preview.first_row,
                          rows_are: preview.rows_are,
                          limit: some,
                        }
                      : wanted!;
                  onImport(seen, preview, chosen.current!);
                }}
              >
                {some !== null
                  ? importEpisodes(some)
                  : preview.more || !preview.count
                    ? "Import all of it"
                    : isAbout
                      ? `Add this to ${itemsOf(preview.count)}`
                      : `Import ${itemsOf(preview.count)}`}
              </Button>
            )}
            <Button
              size="lg"
              variant={canImport ? "ghost" : "secondary"}
              onClick={onCancel ?? (() => setSent(null))}
            >
              {onCancel ? "Choose something else" : "Choose another file"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
