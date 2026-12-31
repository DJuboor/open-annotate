/** The parts of a project: how far each is, what comes first and what is due. */
import { Ellipsis, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { ago, count, percent } from "@/lib/format";
import { othersOutside } from "@/pages/datasets/words";
import { isRunning, JobProgress } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Ago,
  Button,
  type Column,
  confirm,
  DataTable,
  Dialog,
  Field,
  IconButton,
  Input,
  LoadError,
  Menu,
  type Modality,
  RowActions,
  Section,
  StateBar,
  toastError,
} from "@/ui";
import { dayOf, endOfDay } from "../dates";
import { Due, tasksAt } from "../parts";
import { tasksChanged } from "../tasks/data";
import { things } from "../workflow";

type Batch = Schemas["BatchOut"];

export const useBatches = (projectId: string) =>
  api.useQuery(
    "get",
    "/projects/{project_id}/batches",
    { params: { path: { project_id: projectId } } },
    { refetchInterval: (q) => (q.state.data?.some((b) => isRunning(b.job)) ? 1000 : false) },
  );

/** What a finished import left out, which nobody would notice otherwise. */
function leftOut(batch: Batch): string | null {
  if (batch.job?.state === "failed") return batch.job.error;
  const result = resultOf(batch);
  const parts = [
    result.already_there && `${count(result.already_there)} were in the project already`,
    result.failed && `${count(result.failed)} could not be opened`,
  ].filter(Boolean);
  return (
    [parts.length > 0 && `Left out: ${parts.join(", ")}`, othersOutside(result.another_kind ?? {})]
      .filter(Boolean)
      .join(". ") || null
  );
}

const resultOf = ({ job }: Batch) =>
  (job?.result ?? {}) as {
    dataset_id?: string;
    already_there?: number;
    failed?: number;
    /** How many are of each kind that the project does not take. */
    another_kind?: Record<string, number>;
  };

/** The way to a project for what this one does not take. */
function ForOthers({ batch }: { batch: Batch }) {
  const { dataset_id, another_kind = {} } = resultOf(batch);
  const [most] = Object.entries(another_kind).sort((a, b) => b[1] - a[1]);
  if (!useCan("project.create") || !dataset_id || !most) return null;
  const filter = JSON.stringify({ modality: most[0] });
  return (
    <Link
      to={`/projects/new?${new URLSearchParams({ dataset: dataset_id, filter })}`}
      className="text-accent-ink underline-offset-3 hover:underline"
    >
      New project for {things(2, most[0] as Modality)}
    </Link>
  );
}

export function Batches() {
  const project = useProject();
  const manages = useCanInProject("project.manage");
  const { data, error, refetch } = useBatches(project.id);
  const [editing, setEditing] = useState<Batch | null>(null);
  const filling = !!data?.some((b) => isRunning(b.job));
  const wasFilling = useRef(false);
  useEffect(() => {
    if (wasFilling.current && !filling) void tasksChanged();
    wasFilling.current = filling;
  }, [filling]);
  const remove = api.useMutation("delete", "/batches/{batch_id}", {
    onSuccess: () => refresh("/projects/{project_id}/batches"),
    onError: toastError,
  });
  if (error && !data) return <LoadError error={error} retry={refetch} className="py-6" />;

  const columns: Column<Batch>[] = [
    {
      id: "name",
      header: "Batch",
      width: "minmax(12rem,3fr)",
      cell: (b) => {
        const note = leftOut(b);
        return (
          <>
            <span className="block truncate font-medium">{b.name}</span>
            {note && <span className="block truncate text-caption text-ink-3">{note}</span>}
          </>
        );
      },
    },
    {
      id: "progress",
      header: "Done",
      width: "minmax(10rem,2fr)",
      cell: ({ job, progress: p }) =>
        job && isRunning(job) ? (
          <JobProgress job={job} className="w-full" />
        ) : p.total ? (
          <span className="flex w-full items-center gap-3">
            <StateBar progress={p} className="min-w-20 flex-1" />
            <span className="num w-24 text-right text-ink-2" title={percent(p.done / p.total)}>
              {count(p.done)} of {count(p.total)}
            </span>
          </span>
        ) : (
          <span className="text-ink-3">Empty</span>
        ),
    },
    {
      id: "priority",
      header: "Priority",
      width: "5rem",
      cell: (b) => (b.priority ? count(b.priority) : <span className="text-ink-3">Normal</span>),
    },
    {
      id: "due",
      header: "Due",
      width: "7rem",
      cell: (b) => <Due at={b.due_at} open={b.progress.todo + b.progress.review > 0} />,
    },
    { id: "added", header: "Added", width: "6.5rem", cell: (b) => <Ago value={b.created_at} /> },
  ];
  if (manages)
    columns.push({
      id: "more",
      header: "",
      width: "3.5rem",
      align: "right",
      cell: (b) => (
        <RowActions>
          <IconButton
            icon={Pencil}
            size="xs"
            label="Priority, due date and name"
            onClick={() => setEditing(b)}
          />
          {b.progress.total === 0 && !isRunning(b.job) && (
            <Menu
              trigger={<IconButton icon={Ellipsis} label="More" size="xs" />}
              items={[
                {
                  label: "Remove this empty batch",
                  icon: Trash2,
                  danger: true,
                  onSelect: async () => {
                    const title = `Remove “${b.name}”?`;
                    if (await confirm({ title, action: "Remove", danger: true }))
                      remove.mutate({ params: { path: { batch_id: b.id } } });
                  },
                },
              ]}
            />
          )}
        </RowActions>
      ),
    });
  const editor = editing && (
    <EditBatch batch={editing} others={data ?? []} onClose={() => setEditing(null)} />
  );
  const only = data?.length === 1 ? data[0] : undefined;
  if (!data) return null;
  if (only?.progress.total && !isRunning(only.job)) {
    // A table with one row would repeat what the page says already.
    const note = leftOut(only);
    return (
      <div className="mt-12 flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-4 text-small">
        <p className="min-w-0 flex-1 text-pretty text-ink-3 max-sm:basis-full">
          All of it came as one batch, <span className="text-ink-2">{only.name}</span>,{" "}
          {ago(only.created_at)}.{note && ` ${note}.`} <ForOthers batch={only} />
        </p>
        {only.priority !== 0 && only.progress.todo + only.progress.review > 0 && (
          <span className="num text-ink-3">Priority {count(only.priority)}</span>
        )}
        {only.due_at && (
          <span className="flex items-center gap-1.5 text-ink-3">
            {new Date(only.due_at) > new Date() && "Due"}
            <Due at={only.due_at} open={only.progress.done < only.progress.total} />
          </span>
        )}
        {manages && (
          <Button
            size="xs"
            variant="ghost"
            icon={Pencil}
            className={cn(!only.due_at && "max-sm:-ml-2.5")}
            onClick={() => setEditing(only)}
          >
            Priority and due date
          </Button>
        )}
        {editor}
      </div>
    );
  }
  return (
    <Section title="Batches">
      <div className="overflow-x-auto">
        <DataTable
          label="Batches"
          className="min-w-[46rem]"
          rowHeight={52}
          rows={data}
          rowKey={(b) => b.id}
          to={(b) => tasksAt(project.id, { batch: b.id })}
          columns={columns}
          empty={<p className="border-t py-3 text-ink-3 text-small">No batches yet.</p>}
        />
      </div>
      {editor}
    </Section>
  );
}

function EditBatch({
  batch,
  others,
  onClose,
}: {
  batch: Batch;
  others: Batch[];
  onClose: () => void;
}) {
  const [name, setName] = useState(batch.name);
  const [priority, setPriority] = useState(String(batch.priority));
  const [due, setDue] = useState(batch.due_at ? dayOf(batch.due_at) : "");
  const save = api.useMutation("patch", "/batches/{batch_id}", {
    onSuccess: () => {
      void refresh(
        "/projects/{project_id}/batches",
        "/projects/{project_id}",
        "/projects/{project_id}/tasks/query",
        "/orgs/{org_id}/projects",
        "/me/work",
        "/orgs/{org_id}/jobs",
      );
      onClose();
    },
  });
  const failed = save.error instanceof ApiError ? save.error : null;
  const highest = Math.max(...others.filter((b) => b.id !== batch.id).map((b) => b.priority), 0);
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={batch.name}
      onSubmit={() =>
        save.mutate({
          params: { path: { batch_id: batch.id } },
          body: {
            name: name.trim(),
            priority: Number(priority) || 0,
            due_at: due ? endOfDay(due) : null,
          },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!name.trim()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <BatchFields
          {...{ name, setName, priority, setPriority, due, setDue, highest }}
          errorOf={(field) => failed?.field(field)}
          others={others.length > 1}
        />
        {failed && !failed.fields.length && (
          <p role="alert" className="text-bad text-small">
            {failed.message}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** Name, priority and due date of a batch, for a new one and for changing one. */
export function BatchFields({
  name,
  setName,
  priority,
  setPriority,
  due,
  setDue,
  highest,
  others,
  errorOf,
}: {
  name: string;
  setName: (v: string) => void;
  priority: string;
  setPriority: (v: string) => void;
  due: string;
  setDue: (v: string) => void;
  /** Of the other batches, so people know what a higher number is. */
  highest: number;
  others: boolean;
  errorOf: (field: string) => string | undefined;
}) {
  return (
    <>
      <Field label="Name" error={errorOf("name")}>
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field
          label="Priority"
          error={errorOf("priority")}
          hint={
            others
              ? `People get the highest first, also among projects. The highest of the others is ${highest}.`
              : "Normal is 0. People get projects with a higher one first."
          }
        >
          <Input
            type="number"
            min={-1000}
            max={1000}
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
          />
        </Field>
        <Field label="Due" optional error={errorOf("due_at")}>
          <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </Field>
      </div>
    </>
  );
}
