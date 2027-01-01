/** Files of the connected bucket: one folder, or what a pattern matches. They stay where they are. */
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, File, Folder } from "lucide-react";
import { useState } from "react";
import { api, refresh } from "@/api/client";
import { bytes, count, plural } from "@/lib/format";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  ButtonLink,
  Empty,
  Field,
  Input,
  LoadError,
  Notice,
  Select,
  Skeleton,
  TextButton,
  toastError,
  Waiting,
} from "@/ui";
import { type Dataset, kindsIn } from "../words";
import { Intro, type WayProps } from "./AddData";
import {
  Examples,
  type Import,
  ImportResult,
  Looking,
  look,
  namesOf,
  Problems,
  useImport,
} from "./Result";

export function FromBucket({ dataset }: WayProps) {
  return (
    <div>
      <Intro title="A connected bucket">
        Items point to the files in the bucket. Nothing is copied, and nothing there is ever
        changed.
      </Intro>
      {dataset.storage_connection_id ? (
        <Browse
          key={dataset.storage_connection_id}
          dataset={dataset}
          storageId={dataset.storage_connection_id}
        />
      ) : (
        <Connect dataset={dataset} />
      )}
    </div>
  );
}

function Connect({ dataset }: { dataset: Dataset }) {
  const org = useOrg();
  const canConnect = useCan("integrations.manage");
  const { data: buckets, error } = api.useQuery("get", "/orgs/{org_id}/storage", {
    params: { path: { org_id: org.id } },
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const save = api.useMutation("patch", "/datasets/{dataset_id}", {
    onSuccess: () => refresh("/datasets/{dataset_id}"),
    onError: toastError,
  });
  if (error) return <LoadError error={error} />;
  if (!buckets) return null;
  if (!buckets.length) {
    return (
      <Empty
        title="No bucket is connected yet"
        className="mx-0 items-start px-0 py-2 text-left"
        action={
          canConnect && (
            <ButtonLink to="/settings/storage" variant="primary">
              Connect a bucket
            </ButtonLink>
          )
        }
      >
        {canConnect
          ? "Connect Amazon S3, Google Cloud Storage, Azure or any S3-compatible store in Settings, then come back."
          : "Ask an administrator to connect one in Settings."}
      </Empty>
    );
  }
  return (
    <form
      className="flex max-w-md items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({
          params: { path: { dataset_id: dataset.id } },
          body: { storage_connection_id: chosen ?? buckets[0]!.id },
        });
      }}
    >
      <Field label="Bucket" className="flex-1">
        <Select
          value={chosen ?? buckets[0]!.id}
          onChange={setChosen}
          options={buckets.map((b) => ({ value: b.id, label: `${b.name} (${b.bucket})` }))}
        />
      </Field>
      <Button type="submit" variant="primary" loading={save.isPending}>
        Use this bucket
      </Button>
    </form>
  );
}

const upTo = (path: string) => path.split("/").filter(Boolean);

function Browse({ dataset, storageId }: { dataset: Dataset; storageId: string }) {
  const [path, setPath] = useState("");
  const [pattern, setPattern] = useState("*");
  const [asked, setAsked] = useState("*");
  const importing = useImport();
  const { data: listing, error } = api.useQuery("get", "/storage/{storage_connection_id}/files", {
    params: { path: { storage_connection_id: storageId }, query: { path } },
  });
  const wanted: Import = { source: "bucket", path, pattern: asked.trim() || "*" };
  const counted = useQuery({
    queryKey: ["import-preview", dataset.id, wanted],
    queryFn: ({ signal }) => look({ dataset_id: dataset.id }, wanted, signal),
    staleTime: 60_000,
    retry: false,
  });
  if (importing.job) {
    return <ImportResult job={importing.job} unit="File" onAgain={importing.again} />;
  }
  const { data: found } = counted;
  const parts = upTo(path);
  const left = found ? Object.values(found.skipped).reduce((a, b) => a + b, 0) : 0;
  const isStale = pattern !== asked;
  return (
    <div className="max-w-3xl space-y-4">
      <div className="overflow-hidden rounded-md bg-pressed/60">
        <p className="flex min-h-11 flex-wrap items-center gap-1 border-b px-4 text-small">
          <TextButton onClick={() => setPath("")}>Whole bucket</TextButton>
          {parts.map((part, i) => (
            <span key={i} className="flex items-center gap-1">
              <ChevronRight className="size-3 text-ink-3" aria-hidden />
              <TextButton onClick={() => setPath(`${parts.slice(0, i + 1).join("/")}/`)}>
                {part}
              </TextButton>
            </span>
          ))}
        </p>
        <div className="h-64 overflow-auto p-1 text-small">
          {error ? (
            <Notice tone="bad" className="m-2">
              {error.message}
            </Notice>
          ) : !listing ? (
            <Waiting>
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="m-2 w-1/3" />
              ))}
            </Waiting>
          ) : (
            <>
              {listing.folders.map((folder) => (
                <button
                  key={folder}
                  type="button"
                  onClick={() => setPath(folder)}
                  className="flex h-9 w-full items-center gap-2.5 rounded-sm px-2.5 pointer-coarse:h-11 text-left hover:bg-hover"
                >
                  <Folder className="size-4 text-ink-3" strokeWidth={1.75} aria-hidden />
                  <span className="truncate">{upTo(folder).at(-1)}</span>
                </button>
              ))}
              {listing.files.map((file) => (
                <p key={file.path} className="flex h-9 items-center gap-2.5 px-2.5 text-ink-2">
                  <File className="size-4 shrink-0 text-ink-4" strokeWidth={1.75} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{upTo(file.path).at(-1)}</span>
                  <span className="num text-ink-3">{bytes(file.size)}</span>
                </p>
              ))}
              {!listing.folders.length && !listing.files.length && (
                <p className="p-2 text-ink-3">This folder is empty</p>
              )}
              {listing.truncated && (
                <p className="px-2 py-1.5 text-ink-3">
                  The first {count(listing.files.length + listing.folders.length)} entries. All of
                  them are imported.
                </p>
              )}
            </>
          )}
        </div>
      </div>
      <form
        className="flex max-w-md items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setAsked(pattern);
        }}
      >
        <Field
          label="Only files that match"
          hint="*.jpg takes files in every folder. day/*/*.jpg takes those two folders down."
          className="flex-1"
        >
          <Input
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            onBlur={() => setAsked(pattern)}
            className="font-mono text-small"
          />
        </Field>
      </form>
      {counted.error || found?.problem ? (
        <Notice tone="bad">{found?.problem ?? counted.error?.message}</Notice>
      ) : !found || isStale || counted.isFetching ? (
        <Looking>Counting files in {parts.at(-1) ?? "the bucket"}</Looking>
      ) : (
        <div className="num text-body">
          <p className="font-[620] text-heading">
            {found.count
              ? `${found.more ? "More than " : ""}${kindsIn(found.kinds)} in ${parts.at(-1) ?? "the bucket"} and the folders below`
              : "No file here can be labeled"}
          </p>
          {left > 0 && (
            <p className="mt-0.5 mb-4 text-ink-2">
              {plural(left, "other file")} left out: {namesOf(found.skipped)}
            </p>
          )}
          {!!(found.kinds.volume || found.kinds.series) && (
            <p className="mb-4 max-w-[70ch] text-ink-2">
              DICOM and EDF files in the bucket keep what they say about patients. Nobody sees it
              here, and it is left out of exports.
            </p>
          )}
          <Problems errors={found.errors} failed={found.failed} notes={found.notes} />
          <div className="mt-4">
            <Examples preview={found} />
          </div>
        </div>
      )}
      <Button
        size="lg"
        variant="primary"
        disabled={!found?.count || isStale || counted.isFetching}
        loading={importing.isStarting}
        onClick={() => void importing.start(dataset.id, wanted)}
      >
        {found && !found.more && found.count
          ? `Add ${count(found.count)} ${found.count === 1 ? "file" : "files"}`
          : "Add all files"}
      </Button>
    </div>
  );
}
