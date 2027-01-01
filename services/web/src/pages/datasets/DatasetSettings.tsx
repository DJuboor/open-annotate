import { Fragment, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { ApiError, api, http, refresh } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useLeaving } from "@/lib/leave";
import { isRunning, JobProgress, useJob } from "@/shell/Jobs";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  Cover,
  confirm,
  Field,
  Input,
  Page,
  Panel,
  SaveBar,
  Section,
  Select,
  Setting,
  Textarea,
  toast,
  toastError,
} from "@/ui";
import { useDatasetMap } from "../explore/data";
import { nameOfWay } from "../explore/ways";
import { usageOf } from "./changes";
import { useThisDataset } from "./Dataset";
import { refreshItems, useIndex } from "./data";
import { KeepDates } from "./Patient";
import { type Dataset, itemsOf, nounOf, tasksOn } from "./words";

export default function DatasetSettings() {
  const dataset = useThisDataset();
  if (!useCan("data.write")) return <Navigate to={`/datasets/${dataset.id}`} replace />;
  return (
    <Page title="Settings" width="text">
      <div className="grid items-start gap-x-10 gap-y-6 md:grid-cols-[minmax(0,1fr)_17rem]">
        <Cover
          looks={dataset.covers}
          room={3}
          className="aspect-3/2 w-full rounded-md max-md:hidden md:order-2"
        />
        <About key={dataset.id} dataset={dataset} />
      </div>
      <Section title="Data">
        <Panel>
          <Bucket dataset={dataset} />
          <SearchIndex dataset={dataset} />
          {!!dataset.modalities.volume && <Patients dataset={dataset} />}
          {!!dataset.modalities.series && <KeepDates dataset={dataset} />}
        </Panel>
      </Section>
      <div className="mt-12">
        <Delete dataset={dataset} />
      </div>
    </Page>
  );
}

function About({ dataset }: { dataset: Dataset }) {
  const [name, setName] = useState(dataset.name);
  const [description, setDescription] = useState(dataset.description ?? "");
  const save = api.useMutation("patch", "/datasets/{dataset_id}", {
    onSuccess: () => {
      toast("Saved");
      void refresh("/datasets/{dataset_id}", "/orgs/{org_id}/datasets");
    },
  });
  const isChanged = name !== dataset.name || description !== (dataset.description ?? "");
  useLeaving(isChanged ? "The new name and description are not saved." : null);
  const store = () =>
    name.trim() &&
    save.mutate({
      params: { path: { dataset_id: dataset.id } },
      body: { name: name.trim(), description: description.trim() || null },
    });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (isChanged) store();
      }}
    >
      <Field
        label="Name"
        error={save.error?.message ?? (name.trim() ? null : "A dataset needs a name")}
      >
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Description" optional>
        <Textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Where this data is from, and what it may be used for"
        />
      </Field>
      <SaveBar
        show={isChanged}
        saving={save.isPending}
        onDiscard={() => {
          setName(dataset.name);
          setDescription(dataset.description ?? "");
          save.reset();
        }}
      />
    </form>
  );
}

function Bucket({ dataset }: { dataset: Dataset }) {
  const org = useOrg();
  const canConnect = useCan("integrations.manage");
  const { data: buckets } = api.useQuery("get", "/orgs/{org_id}/storage", {
    params: { path: { org_id: org.id } },
  });
  const save = api.useMutation("patch", "/datasets/{dataset_id}", {
    onSuccess: () => {
      toast("Saved");
      void refresh("/datasets/{dataset_id}", "/items/{item_id}");
    },
    onError: toastError,
  });
  return (
    <Setting
      title="Connected bucket"
      description="Items can point to files there, which are read where they are and never copied or deleted."
    >
      {buckets?.length ? (
        <Select
          aria-label="Connected bucket"
          size="sm"
          className="w-56"
          disabled={save.isPending}
          value={dataset.storage_connection_id ?? "none"}
          onChange={(id) =>
            save.mutate({
              params: { path: { dataset_id: dataset.id } },
              body: { storage_connection_id: id === "none" ? null : id },
            })
          }
          options={[
            { value: "none", label: "None" },
            ...buckets.map((b) => ({ value: b.id, label: b.name })),
          ]}
        />
      ) : canConnect ? (
        <Link to="/settings/storage" className="text-accent-ink text-small hover:underline">
          Connect a bucket
        </Link>
      ) : (
        <span className="text-ink-3 text-small">None connected</span>
      )}
    </Setting>
  );
}

/** Puts the scans of each patient beside each other, for what was added before that came by itself. */
function Patients({ dataset }: { dataset: Dataset }) {
  const start = api.useMutation("post", "/datasets/{dataset_id}/patients", {
    onError: toastError,
  });
  const job = useJob(start.data?.id, (job) => {
    if (job.error) return toastError(new ApiError(0, "failed", job.error));
    const { linked = 0, patients = 0 } = (job.result ?? {}) as Record<string, number>;
    toast(
      linked
        ? `${plural(linked, "scan")} of ${plural(patients, "patient")} are beside each other`
        : "No scans here belong together",
    );
    void refreshItems();
  });
  return (
    <Setting
      title="Scans of one patient"
      description="Series of one study, the sequences of one MR, and the channels of nnU-Net are shown beside each other when one of them is labeled. For new data this happens by itself."
    >
      <Button
        size="sm"
        loading={start.isPending || (!!job && isRunning(job))}
        onClick={() => start.mutate({ params: { path: { dataset_id: dataset.id } } })}
      >
        Find them again
      </Button>
    </Setting>
  );
}

/** Starts indexing and follows it. */
function useIndexing(datasetId: string) {
  const start = api.useMutation("post", "/datasets/{dataset_id}/index", { onError: toastError });
  const job = useJob(start.data?.id, (job) => {
    if (job.error) toastError(new ApiError(0, "failed", job.error));
    void refresh("/datasets/{dataset_id}/index");
  });
  return {
    job: job && isRunning(job) ? job : undefined,
    isStarting: start.isPending,
    start: () => start.mutate({ params: { path: { dataset_id: datasetId } } }),
  };
}

function SearchIndex({ dataset }: { dataset: Dataset }) {
  const { data: index } = useIndex(dataset.id);
  const canConnect = useCan("integrations.manage");
  const { job, isStarting, start } = useIndexing(dataset.id);
  // How many of them are on each map. What was read may have no voice, and nothing finds it by one.
  const found = useDatasetMap(dataset.id, null).data?.ways;
  const ways = index?.model && index.ways.length > 1 ? index.ways : null;
  const left = index ? index.possible - index.indexed : 0;
  const state = !index
    ? "…"
    : !index.model
      ? "Needs a model that makes embeddings. Install the built-in one with openannotate-server fetch-models, or connect one in Settings."
      : !index.possible
        ? `${index.model} cannot look at any item here.`
        : left > 0
          ? `${count(index.indexed)} of ${count(index.possible)} items are indexed with ${index.model}.`
          : `All ${count(index.possible)} items are indexed with ${index.model}.`;
  return (
    <Setting
      title="Search by meaning"
      description={
        <>
          Finds items by a description, and items like another one. {!ways && state}
          {ways && (
            <span className="mt-2 grid grid-cols-[auto_auto_minmax(0,1fr)] gap-x-4 gap-y-1">
              {ways.map(({ way, model, indexed, possible }) => {
                const points = found?.find((one) => one.way === way)?.points;
                return (
                  <Fragment key={way}>
                    <span className="text-ink">{nameOfWay(way)}</span>
                    <span className="num">
                      {indexed < possible || points == null
                        ? `${count(indexed)} of ${count(possible)} read`
                        : nounOf(dataset, points)}
                    </span>
                    <span>with {model}</span>
                  </Fragment>
                );
              })}
            </span>
          )}
        </>
      }
    >
      {job ? (
        <JobProgress job={job} className="w-56" />
      ) : index && !index.model ? (
        canConnect && (
          <Link to="/settings/models" className="text-accent-ink text-small hover:underline">
            Connect a model
          </Link>
        )
      ) : (
        left > 0 && (
          <Button size="sm" loading={isStarting} onClick={start}>
            {ways ? "Read the rest" : `Index ${itemsOf(left)}`}
          </Button>
        )
      )}
    </Setting>
  );
}

function Delete({ dataset }: { dataset: Dataset }) {
  const go = useNavigate();
  const [isAsking, setAsking] = useState(false);
  const remove = async () => {
    setAsking(true);
    try {
      const usage = await usageOf(dataset.id, { filter: {} });
      const yes = await confirm({
        title: `Delete ${dataset.name}?`,
        body: [
          usage.items ? `${itemsOf(usage.items)} will be deleted.` : "It is empty.",
          usage.tasks > 0 && `So will ${tasksOn(usage)}.`,
          "This cannot be undone.",
        ]
          .filter(Boolean)
          .join(" "),
        action: "Delete dataset",
        danger: true,
        typed: dataset.name,
      });
      if (!yes) return;
      await http.DELETE("/datasets/{dataset_id}", {
        params: { path: { dataset_id: dataset.id }, query: { confirm: dataset.name } },
      });
      go("/datasets", { replace: true });
      toast(`${dataset.name} deleted`);
      await refresh("/orgs/{org_id}/datasets");
    } catch (error) {
      toastError(error);
    } finally {
      setAsking(false);
    }
  };
  return (
    <Panel>
      <Setting
        title="Delete this dataset"
        description="With its items, their tasks and labels in every project, and uploaded files. Files in a connected bucket stay."
      >
        <Button size="sm" className="text-bad" loading={isAsking} onClick={remove}>
          Delete dataset
        </Button>
      </Setting>
    </Panel>
  );
}
