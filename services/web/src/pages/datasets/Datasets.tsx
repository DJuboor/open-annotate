import { Database, Lock, Plus } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useCan, useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  Cover,
  Dialog,
  Empty,
  Field,
  FileDrop,
  type FoundFile,
  Input,
  LoadError,
  Notice,
  Page,
  SearchInput,
  Select,
  Skeleton,
  Spinner,
  TextButton,
  Waiting,
} from "@/ui";
import { NewFromTable } from "./add/FromTable";
import type { Tables } from "./add/intake";
import { FileButtons } from "./add/pick";
import { useIntake, useMoveIn } from "./add/useIntake";
import { type Dataset, kindsIn, mainKind } from "./words";

export default function Datasets() {
  const org = useOrg();
  const canRead = useCan("data.read");
  const canWrite = useCan("data.write");
  const { one, openPanel, closePanel } = useAddress();
  const [words, setWords] = useState("");
  const {
    data: datasets,
    error,
    refetch,
  } = api.useQuery(
    "get",
    "/orgs/{org_id}/datasets",
    { params: { path: { org_id: org.id } } },
    { enabled: canRead },
  );
  useShortcuts([
    {
      keys: "/",
      label: "Search",
      group: "Datasets",
      run: () => document.getElementById("find-datasets")?.focus(),
    },
  ]);
  const create = () => openPanel({ new: "1" });
  const go = useNavigate();
  const open = (id: string) => go(`/datasets/${id}`);
  const [table, setTable] = useState<Tables | null>(null);
  const [labeled, setLabeled] = useState<{ files: FoundFile[]; labels: FoundFile[] } | null>(null);
  const { take, isTaking, problem } = useIntake(open, setTable, (files, labels) =>
    setLabeled({ files, labels }),
  );
  const moveIn = useMoveIn();
  const receive = (files: FoundFile[]) => {
    if (one("new")) closePanel({ new: null }); // it would cover what is said about the files
    void take(files);
  };

  if (!canRead) return <NoAccess />;
  if (table)
    return (
      <Page title="New dataset">
        <NewFromTable tables={table} onDataset={open} onCancel={() => setTable(null)} />
      </Page>
    );
  const typed = words.trim().toLowerCase();
  const found = datasets?.filter((d) =>
    `${d.name} ${d.description ?? ""}`.toLowerCase().includes(typed),
  );
  return (
    <Page
      title="Datasets"
      description="The files and texts of your organization. Projects label items from here, and several can share them."
      actions={
        canWrite && (
          <Button variant="primary" icon={Plus} onClick={create}>
            New dataset
          </Button>
        )
      }
    >
      {problem && (
        <Notice tone="bad" title="Nothing here can be labeled" className="mb-6">
          {problem}
        </Notice>
      )}
      {labeled && !isTaking && (
        <Notice
          tone="warn"
          title={
            labeled.labels.length
              ? `${plural(labeled.labels.length, "file")} with labels`
              : "These files have labels"
          }
          className="mb-6"
          action={
            <div className="flex flex-wrap gap-2">
              {moveIn && (
                <Button size="xs" onClick={() => moveIn(labeled.files)}>
                  Make a project with them
                </Button>
              )}
              <Button
                size="xs"
                onClick={() => {
                  const labels = new Set(labeled.labels);
                  setLabeled(null);
                  void take(
                    labeled.files.filter((f) => !labels.has(f)),
                    true,
                  );
                }}
              >
                Go on without the labels
              </Button>
            </div>
          }
        >
          A dataset has no labels. They go into a project, together with the files they are about.
        </Notice>
      )}
      <FileDrop page disabled={!canWrite} hint="Drop to make a dataset" onFiles={receive}>
        {isTaking ? (
          <p className="flex items-center gap-3 font-[600] text-heading" role="status">
            <Spinner className="size-6 text-accent" /> Looking at the files
          </p>
        ) : error ? (
          <LoadError error={error} retry={refetch} />
        ) : !found ? (
          <Waiting>
            <div className={TILES}>
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i}>
                  <Skeleton className="aspect-2/1 h-auto w-full rounded-md" />
                  <Skeleton className="mt-3 w-1/2" />
                </div>
              ))}
            </div>
          </Waiting>
        ) : !datasets?.length ? (
          <Empty
            icon={Database}
            title={canWrite ? "Drop files or a folder here" : "No datasets yet"}
            action={
              canWrite && (
                <FileButtons onFiles={take} className="flex flex-wrap justify-center gap-2" />
              )
            }
          >
            {canWrite ? (
              <>
                They become a dataset. Images, video, audio, documents, texts, chats, agent traces
                and point clouds can be mixed. For files in a bucket or on the web,{" "}
                <TextButton onClick={create}>make an empty one</TextButton> first.
              </>
            ) : (
              "They appear here when somebody adds one."
            )}
          </Empty>
        ) : (
          <>
            {datasets.length > 6 && (
              <SearchInput
                id="find-datasets"
                value={words}
                onChange={setWords}
                placeholder="Search datasets"
                className="mb-5"
              />
            )}
            {found.length ? (
              <ul className={TILES}>
                {found.map((d) => (
                  <Card key={d.id} dataset={d} />
                ))}
              </ul>
            ) : (
              <Empty title={`No dataset is called "${words.trim()}"`} />
            )}
          </>
        )}
      </FileDrop>
      {canWrite && one("new") && <NewDataset onClose={() => closePanel({ new: null })} />}
    </Page>
  );
}

const TILES = "grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-x-6 gap-y-8";

/** What the pages of this folder say to people who only label. */
export function NoAccess() {
  return (
    <Page title="Datasets">
      <Empty icon={Lock} title="Your role does not open this page">
        You find what there is to label for you on the home page.
      </Empty>
    </Page>
  );
}

function Card({ dataset }: { dataset: Dataset }) {
  return (
    <li className="relative min-w-0">
      <Cover
        looks={dataset.covers}
        modality={mainKind(dataset)}
        className="aspect-16/10 rounded-md"
      />
      <Link
        to={`/datasets/${dataset.id}`}
        className="mt-2.5 block truncate rounded-md font-medium text-body after:absolute after:inset-0"
      >
        {dataset.name}
      </Link>
      <p className="num truncate text-ink-2 text-small">
        {dataset.item_count ? kindsIn(dataset.modalities) : "Empty"}
      </p>
      <p className="text-caption text-ink-3">
        Changed <Ago value={dataset.updated_at} />
      </p>
    </li>
  );
}

function NewDataset({ onClose }: { onClose: () => void }) {
  const org = useOrg();
  const go = useNavigate();
  const [name, setName] = useState("");
  const [bucket, setBucket] = useState("none");
  const { data: buckets } = api.useQuery("get", "/orgs/{org_id}/storage", {
    params: { path: { org_id: org.id } },
  });
  const create = api.useMutation("post", "/orgs/{org_id}/datasets", {
    onSuccess: (dataset) => {
      void refresh("/orgs/{org_id}/datasets");
      go(`/datasets/${dataset.id}${bucket === "none" ? "" : "?add=bucket"}`, { replace: true });
    },
  });
  return (
    <Dialog
      open
      onOpenChange={onClose}
      title="New dataset"
      description="Or drop files on this page. They become one at once."
      onSubmit={() =>
        name.trim() &&
        create.mutate({
          params: { path: { org_id: org.id } },
          body: { name: name.trim(), storage_connection_id: bucket === "none" ? null : bucket },
        })
      }
      footer={
        <Button type="submit" variant="primary" disabled={!name.trim()} loading={create.isPending}>
          Create dataset
        </Button>
      }
    >
      <div className="space-y-4">
        <Field label="Name" error={create.error?.message}>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Street scenes, winter"
          />
        </Field>
        {!!buckets?.length && (
          <Field
            label="Files are in"
            hint={
              bucket !== "none" && "Items point to files in this bucket. Nothing is copied from it."
            }
          >
            <Select
              value={bucket}
              onChange={setBucket}
              options={[
                { value: "none", label: "Files that are uploaded here" },
                ...buckets.map((b) => ({ value: b.id, label: `${b.name} (${b.bucket})` })),
              ]}
            />
          </Field>
        )}
      </div>
    </Dialog>
  );
}
