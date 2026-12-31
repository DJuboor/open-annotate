/** Adding a dataset, a part of it, a random sample or new files to a project, as a batch. */
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { ApiError, api, refresh } from "@/api/client";
import { plural } from "@/lib/format";
import { NewFromTable } from "@/pages/datasets/add/FromTable";
import type { Tables } from "@/pages/datasets/add/intake";
import { OtherTables } from "@/pages/datasets/add/OtherTables";
import { useIntake } from "@/pages/datasets/add/useIntake";
import { finished } from "@/pages/datasets/changes";
import { alsoAddTo, useUploads } from "@/pages/datasets/uploads";
import { useCan } from "@/shell/me";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  Dialog,
  Empty,
  FileDrop,
  LoadError,
  MODALITIES,
  Notice,
  Skeleton,
  toast,
  toastError,
} from "@/ui";
import {
  AddTile,
  type Chosen,
  ChosenPart,
  DatasetTiles,
  NothingToLabel,
  partInWords,
  selectionOf,
  useChosenCount,
  useUsable,
} from "../DataPicker";
import { endOfDay } from "../dates";
import { carry } from "../import/carry";
import { freeName, items } from "../workflow";
import { BatchFields, useBatches } from "./Batches";

export function AddData({
  from,
  onClose,
}: {
  /** The dataset that is chosen at first, if this is the id of one. */
  from: string;
  onClose: () => void;
}) {
  const project = useProject();
  const kind = project.modality;
  const canAdd = useCan("data.write");
  const canImport = useCanInProject("project.manage");
  const { datasets, arrivalOf, error, refetch } = useUsable(kind);
  const { data: batches } = useBatches(project.id);
  const [picked, setPicked] = useState<Chosen | null>(null);
  const [typedName, setName] = useState<string | null>(null);
  const [priority, setPriority] = useState("0");
  const [due, setDue] = useState("");
  const all = (datasetId: string): Chosen => ({
    datasetId,
    modality: kind,
    filter: { not_in_project: project.id },
    sample: null,
  });
  const first = datasets?.length === 1 ? datasets[0] : datasets?.find((d) => d.id === from);
  const chosen = picked ?? (first ? all(first.id) : null);
  const dataset = datasets?.find((d) => d.id === chosen?.datasetId);
  const { taken, failed: broken = 0 } = useChosenCount(chosen);
  // When nothing is left, whether that is because the project has it already.
  const { matching: anywhere } = useChosenCount(
    chosen && taken === 0
      ? { ...chosen, filter: { ...chosen.filter, not_in_project: undefined } }
      : null,
  );
  const upload = useUploads((s) =>
    s.uploads.find((u) => u.datasetId === chosen?.datasetId && u.state !== "finished"),
  );
  const [table, setTable] = useState<Tables | null>(null);
  const { take, isTaking, problem } = useIntake((id) => setPicked(all(id)), setTable);
  const go = useNavigate();
  const { labels = [], tables = [], about = [] } = (chosen && arrivalOf(chosen.datasetId)) ?? {};
  const described = about.filter((f) => !labels.includes(f)); // which are spoken of already
  const importPage = `/projects/${project.id}/export/import`;
  const name = typedName ?? freeName(dataset?.name ?? "", batches?.map((b) => b.name) ?? []);
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);
  const add = api.useMutation("post", "/projects/{project_id}/batches", {
    onSuccess: async ({ job }) => {
      if (upload && chosen && !partInWords(chosen)) alsoAddTo(upload.datasetId, project.id);
      void refresh("/projects/{project_id}/batches", "/orgs/{org_id}/jobs");
      const importLabels = () => {
        carry(labels);
        go(importPage);
      };
      if (!labels.length || !canImport) return onClose();
      if (!upload) {
        // Labels find their pictures only when these are in the project.
        await (job && finished(job).catch(toastError));
        if (isOpen.current) return importLabels();
      } else onClose();
      const pictures = upload ? "The pictures are on their way" : "The pictures are here";
      toast(`${pictures}. Their ${plural(labels.length, "file")} with labels can follow`, {
        label: "Import labels",
        run: importLabels,
      });
    },
  });
  if (table)
    return (
      <Dialog open size="lg" onOpenChange={(open) => !open && onClose()} title="Add data">
        <NewFromTable
          tables={table}
          onDataset={(id) => {
            setTable(null);
            setPicked(all(id));
          }}
          onCancel={() => setTable(null)}
        />
      </Dialog>
    );
  const failed = add.error instanceof ApiError ? add.error : null;
  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(open) => !open && onClose()}
      title="Add data"
      description="Items that are in this project already are left out."
      onSubmit={() =>
        chosen &&
        taken &&
        add.mutate({
          params: { path: { project_id: project.id } },
          body: {
            name: name.trim(),
            dataset_id: chosen.datasetId,
            items: selectionOf(chosen),
            priority: Number(priority) || 0,
            due_at: due ? endOfDay(due) : null,
          },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            loading={add.isPending}
            disabled={!taken || !name.trim()}
          >
            {taken ? `Add ${items(taken, kind)}` : "Add"}
          </Button>
        </>
      }
    >
      <FileDrop page disabled={!canAdd} onFiles={take} className="pb-1">
        {problem && (
          <Notice tone="bad" title="Nothing here can be labeled" className="mb-5">
            {problem}
          </Notice>
        )}
        {error && !datasets ? (
          <LoadError error={error} retry={refetch} className="py-6" />
        ) : !datasets ? (
          <Skeleton className="h-48 w-full rounded-md" />
        ) : (
          <>
            {!datasets.length && (
              <Empty title={`No dataset has ${MODALITIES[kind].name.toLowerCase()}`} />
            )}
            <DatasetTiles
              datasets={datasets}
              arrivalOf={arrivalOf}
              chosen={chosen?.datasetId}
              onPick={(d) => setPicked(all(d.id))}
              onlyKind={kind}
              lead={canAdd && <AddTile take={take} isTaking={isTaking} />}
            />
          </>
        )}
        {chosen && dataset && (
          <div className="mt-7 space-y-5">
            {labels.length > 0 && (
              <Notice tone="warn" title={`${plural(labels.length, "file")} with labels`}>
                {canImport
                  ? upload
                    ? "Add the pictures first. Then you can import their labels."
                    : "Add the pictures, and their labels come next."
                  : "They are left out. A manager can import them when the pictures are here."}
              </Notice>
            )}
            {tables.length + described.length > 0 && (
              <Notice tone={tables.length ? "warn" : "info"}>
                <OtherTables
                  tables={tables}
                  about={described}
                  onOpen={(file) => setTable({ files: [file] })}
                />
              </Notice>
            )}
            <ChosenPart chosen={chosen} dataset={dataset} onChange={setPicked} />
            {taken === 0 && (
              <div className="text-body text-ink-2">
                {upload ? (
                  "The first files are on their way."
                ) : anywhere === 0 ? (
                  <NothingToLabel chosen={chosen} failed={broken} />
                ) : (
                  anywhere &&
                  `${
                    broken
                      ? `${items(broken, kind)} could not be opened. Everything else`
                      : "Everything"
                  } that matches is in this project already. Take another part or another dataset.`
                )}
              </div>
            )}
            {taken !== 0 && (
              <BatchFields
                {...{ name, setName, priority, setPriority, due, setDue }}
                highest={Math.max(...(batches ?? []).map((b) => b.priority), 0)}
                others={!!batches?.length}
                errorOf={(field) => failed?.field(field)}
              />
            )}
          </div>
        )}
        {canImport && (
          <p className="mt-6 text-body text-ink-2">
            Do you have labels for items of this project?{" "}
            <Link to={importPage} className="text-accent-ink hover:underline">
              Bring in a file with labels
            </Link>
          </p>
        )}
        {failed && !failed.fields.length && (
          <Notice tone="bad" className="mt-5">
            {failed.message}
          </Notice>
        )}
      </FileDrop>
    </Dialog>
  );
}
