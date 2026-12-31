/** What an import would do, how far it is, and what it did. */
import { CircleCheck } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useParams } from "react-router";
import { http, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, plural } from "@/lib/format";
import { JobProgress, useJob } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { Button, ButtonLink, Cover, ItemName, Notice, Spinner, toastError } from "@/ui";
import { refreshItems } from "../data";
import { isNamed, itemsOf } from "../words";
import { endingsOf } from "./check";

export type ImportPreview = Schemas["openannotate_server__imports__ImportPreview"];
export type Import =
  | ({ source: "bucket" } & Schemas["BucketImport"])
  | ({ source: "file" } & Schemas["FileImport"])
  | ({ source: "huggingface" } & Schemas["HuggingFaceImport"])
  | ({ source: "traces" } & Schemas["TraceImport"]);

/** Where the items go: into a dataset, or into one that an organization gets for them. */
export type Place = { dataset_id: string } | { org_id: string };

/** Tries an import on its first rows. */
export async function look(at: Place, wanted: Import, signal?: AbortSignal) {
  if ("org_id" in at) {
    const { data } = await http.POST("/orgs/{org_id}/imports/preview", {
      params: { path: at },
      body: wanted as Schemas["FileImport"],
      signal,
    });
    return data!;
  }
  const { data } = await http.POST("/datasets/{dataset_id}/imports/preview", {
    params: { path: at },
    body: wanted,
    signal,
  });
  return data!;
}

/** Starts an import and follows it. */
export function useImport(onEnd?: (job: Schemas["JobOut"]) => void) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [isStarting, setStarting] = useState(false);
  const job = useJob(jobId, (ended) => {
    void refreshItems();
    onEnd?.(ended);
  });
  return {
    job,
    isStarting,
    again: () => setJobId(null),
    async start(datasetId: string, wanted: Import) {
      setStarting(true);
      try {
        const { data } = await http.POST("/datasets/{dataset_id}/imports", {
          params: { path: { dataset_id: datasetId } },
          body: wanted,
        });
        setJobId(data!.id);
      } catch (error) {
        toastError(error);
      } finally {
        setStarting(false);
      }
    },
  };
}

export interface Report {
  created?: number;
  updated?: number;
  repeated?: number;
  failed?: number;
  skipped?: Record<string, number>;
  errors?: { row?: number; key?: string; message?: string }[];
  notes?: string[];
  rows_are?: "items" | "descriptions";
}

/** Rows without a key of their own that say the same are one item. */
export const repeatsOf = (n: number, unit = "row"): string =>
  `${plural(n, unit)} ${n === 1 ? "repeats another and is" : "repeat another and are"} one item with it`;

const sum = (parts: Record<string, number>) => Object.values(parts).reduce((a, b) => a + b, 0);

export function ImportResult({
  job,
  unit = "Row",
  onAgain,
  children,
}: {
  job: Schemas["JobOut"];
  /** What the numbers of errors count. */
  unit?: string;
  onAgain: () => void;
  /** What else to say when items came in. */
  children?: ReactNode;
}) {
  const isOver = job.state !== "queued" && job.state !== "running";
  const {
    created = 0,
    updated = 0,
    repeated = 0,
    failed = 0,
    ...rest
  } = (job.result ?? {}) as Report;
  const skipped = rest.skipped ?? {};
  const isAbout = rest.rows_are === "descriptions";
  const errors = rest.errors ?? [];
  if (!isOver) {
    return (
      <div className="max-w-2xl rounded-md bg-pressed/60 p-5">
        <JobProgress job={job} />
        <p className="mt-2 text-ink-3 text-small">
          This goes on when you leave the page. The ring in the sidebar shows how far it is.
        </p>
      </div>
    );
  }
  return (
    <Done
      onAgain={onAgain}
      isGood={created + updated > 0}
      title={
        job.state !== "succeeded"
          ? (job.error ?? "The import was stopped")
          : isAbout && updated
            ? `${itemsOf(updated)} described`
            : created || updated
              ? `${itemsOf(created)} added`
              : "Nothing was added"
      }
    >
      <ul className="num space-y-1 text-body text-ink-2">
        {updated > 0 && !isAbout && <li>{itemsOf(updated)} here already, now up to date</li>}
        {repeated > 0 && <li>{repeatsOf(repeated, unit.toLowerCase())}</li>}
        {sum(skipped) > 0 && (
          <li>
            {plural(sum(skipped), "file")} left out, because this kind cannot be labeled:{" "}
            {namesOf(skipped)}
          </li>
        )}
        {failed > 0 && <li className="text-bad">{itemsOf(failed)} failed</li>}
      </ul>
      {created + updated > 0 && children}
      <Problems errors={errors} failed={failed} unit={unit} notes={rest.notes ?? []} />
    </Done>
  );
}

/** The endings of files that were left out. */
export const namesOf = (skipped: Record<string, number>): string => endingsOf(Object.keys(skipped));

/** What came in, and where to go from here. */
export function Done({
  title,
  isGood,
  onAgain,
  children,
}: {
  title: string;
  /** Something came in, so there is something to look at. */
  isGood: boolean;
  onAgain: () => void;
  children: ReactNode;
}) {
  const { set } = useAddress();
  const { datasetId } = useParams();
  const canCreate = useCan("project.create");
  return (
    <section className="max-w-3xl animate-rise" aria-live="polite">
      <h2 className="num mb-2 flex items-center gap-3 font-[640] text-title">
        {isGood && <CircleCheck className="size-7 shrink-0 text-good" aria-hidden />}
        {title}
      </h2>
      {children}
      <div className="mt-6 flex flex-wrap gap-2 max-sm:flex-col">
        {isGood && (
          <Button variant="primary" onClick={() => set({ add: null, sort: null }, { push: true })}>
            Show items
          </Button>
        )}
        {isGood && canCreate && (
          <ButtonLink to={`/projects/new?dataset=${datasetId}`}>New project with them</ButtonLink>
        )}
        <Button variant={isGood ? "ghost" : "primary"} onClick={onAgain}>
          {isGood ? "Add more" : "Try again"}
        </Button>
      </div>
    </section>
  );
}

export function Problems({
  errors,
  failed,
  unit = "Row",
  notes,
}: {
  errors: Report["errors"];
  failed: number;
  unit?: string;
  notes: string[];
}) {
  return (
    <>
      {notes.map((note) => (
        <Notice key={note} tone="warn" className="mt-3">
          {note}
        </Notice>
      ))}
      {!!errors?.length && (
        <div className="mt-3 max-h-56 overflow-auto rounded-sm bg-sunken px-3 py-2">
          <table className="w-full text-small">
            <tbody>
              {errors.map((e, i) => (
                <tr key={i} className="align-top">
                  <td className="whitespace-nowrap pr-4 text-ink-3">
                    {e.row != null ? `${unit} ${count(e.row)}` : e.key}
                  </td>
                  <td className="[overflow-wrap:anywhere]">{e.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {failed > errors.length && (
            <p className="mt-1 text-ink-3 text-small">
              and {count(failed - errors.length)} more like these
            </p>
          )}
        </div>
      )}
    </>
  );
}

/** The first items as they would be added, as pictures. */
export function Examples({ preview }: { preview: ImportPreview }) {
  const shown = preview.items.flatMap((i) => (i.modality ? [{ ...i, modality: i.modality }] : []));
  if (!shown.length) return null;
  return (
    <ul aria-label="The first items" className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-4">
      {shown.slice(0, 4).map((item, i) => (
        <li key={i} className="min-w-0">
          <Cover
            looks={[{ ...item, thumb_url: item.thumb_url ?? null }]}
            modality={item.modality}
            room={1}
            className="aspect-3/2 w-full rounded-sm"
          />
          {isNamed(item.key) && (
            <ItemName name={item.key} className="mt-1.5 text-ink-2 text-small" />
          )}
          {item.tags.length > 0 && (
            <p className="truncate text-caption text-ink-3">{item.tags.join(", ")}</p>
          )}
        </li>
      ))}
    </ul>
  );
}

export const Looking = ({ children }: { children: ReactNode }) => (
  <p className="num flex items-center gap-2.5 py-2 text-body text-ink-2" role="status">
    <Spinner className="text-accent" />
    {children}
  </p>
);
