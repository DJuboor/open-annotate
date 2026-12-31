/** Exports stay: download them again, repeat them with today's labels, or see what was lost. */
import { Download, RefreshCw, Trash2 } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { bytes, count, dateTime, plural } from "@/lib/format";
import { isRunning, JobProgress } from "@/shell/Jobs";
import { type Project, useProject } from "@/shell/project";
import {
  Ago,
  announce,
  Button,
  ButtonLink,
  Code,
  type Column,
  CopyField,
  confirm,
  DataTable,
  IconButton,
  LoadError,
  Notice,
  Person,
  Section,
  Sheet,
  toast,
  toastError,
} from "@/ui";
import { describe } from "./Form";
import { type Format, labelsInWords, loadCode } from "./formats";
import { useExports } from "./Preview";

type Export = Schemas["ExportOut"];

export function useMakeExport() {
  return api.useMutation("post", "/projects/{project_id}/exports", {
    onSuccess: () => refresh("/projects/{project_id}/exports", "/orgs/{org_id}/jobs"),
    onError: toastError,
  });
}

const paramsOf = (projectId: string) => ({ params: { path: { project_id: projectId } } });

/** The export that somebody has just asked for, next to the button that made it. */
export function Made({ id }: { id: string }) {
  const { data } = useExports(useProject().id);
  const made = data?.find((e) => e.id === id);
  const isReady = !!made?.url;
  useEffect(() => {
    if (isReady) announce("Your export is ready to download");
  }, [isReady]);
  if (!made) return null;
  if (made.url) return <DownloadExport of={made} />;
  return made.job && <JobProgress job={made.job} />;
}

function DownloadExport({ of: e }: { of: Export }) {
  return (
    <ButtonLink to={e.url!} reloadDocument download icon={Download}>
      Download{e.size_bytes ? ` (${bytes(e.size_bytes)})` : ""}
    </ButtonLink>
  );
}

export function History({ formats }: { formats: Format[] }) {
  const project = useProject();
  const { one, set, openPanel, closePanel } = useAddress();
  const params = paramsOf(project.id);
  const { data, error, refetch } = useExports(project.id);
  const make = useMakeExport();
  const remove = api.useMutation("delete", "/exports/{export_id}", {
    onSuccess: () => {
      set({ export: null });
      return refresh("/projects/{project_id}/exports");
    },
    onError: toastError,
  });
  if (error && !data) return <LoadError error={error} retry={refetch} className="mt-10" />;
  if (!data?.length) return null;
  const nameOf = (id: string) => formats.find((f) => f.id === id)?.name ?? id;
  const repeat = (e: Export) =>
    make.mutate(
      { ...params, body: { name: e.name, format: e.format, options: e.options } },
      { onSuccess: () => toast("Making it again with today's labels") },
    );
  const ask = async (e: Export) => {
    const yes = await confirm({
      title: `Delete ${e.name}?`,
      body: "The file is deleted. The labels in the project stay.",
      action: "Delete export",
      danger: true,
    });
    if (yes) remove.mutate({ params: { path: { export_id: e.id } } });
  };
  const columns: Column<Export>[] = [
    {
      id: "name",
      header: "Export",
      width: "minmax(12rem,2fr)",
      cell: (e) =>
        e.job && e.job.state !== "succeeded" ? (
          <JobProgress job={e.job} className="w-full max-w-64" />
        ) : (
          <span className="truncate font-medium">{e.name}</span>
        ),
    },
    {
      id: "format",
      header: "Format",
      width: "minmax(8rem,1fr)",
      phone: "hidden",
      cell: (e) => <span className="truncate">{nameOf(e.format)}</span>,
    },
    {
      id: "when",
      header: "Made",
      width: "7rem",
      phone: "bare",
      cell: (e) => <Ago value={e.created_at} />,
    },
    {
      id: "who",
      header: "By",
      width: "minmax(8rem,1fr)",
      phone: "bare",
      cell: (e) => e.created_by && <Person user={e.created_by} size="sm" />,
    },
    {
      id: "schema",
      header: "Schema",
      width: "5rem",
      phone: "hidden",
      cell: (e) => `v${e.schema_version}`,
    },
    {
      id: "items",
      header: "Items",
      width: "5rem",
      align: "right",
      cell: (e) => number(e.task_count),
    },
    {
      id: "labels",
      header: "Labels",
      width: "minmax(9rem,1fr)",
      cell: (e) => <span className="num truncate">{labelsOf(e, project)}</span>,
    },
    {
      id: "do",
      header: "",
      width: "6.5rem",
      align: "right",
      phone: "aside",
      cell: (e) => (
        // Above the button that opens the row and fills it.
        <span className="relative z-10 flex justify-end">
          {e.url && (
            <a
              href={e.url}
              download
              aria-label={`Download ${e.name}`}
              title={`Download${e.size_bytes ? `, ${bytes(e.size_bytes)}` : ""}`}
              className="grid size-8.5 place-items-center rounded-sm text-ink-2 hover:bg-hover hover:text-ink pointer-coarse:size-11"
            >
              <Download className="size-4" aria-hidden />
            </a>
          )}
          {!isRunning(e.job) && (
            <IconButton
              icon={RefreshCw}
              label="Repeat with today's labels"
              onClick={() => repeat(e)}
            />
          )}
        </span>
      ),
    },
  ];
  const open = data.find((e) => e.id === one("export"));
  return (
    <Section title="Earlier exports">
      <DataTable
        label="Earlier exports"
        rows={data}
        columns={columns}
        rowKey={(e) => e.id}
        onOpen={(e) => openPanel({ export: e.id })}
      />
      <Sheet
        open={!!open}
        onOpenChange={(isOpen) => !isOpen && closePanel({ export: null })}
        title={open?.name}
      >
        {open && (
          <Details of={open} format={nameOf(open.format)}>
            {open.url && <DownloadExport of={open} />}
            {!isRunning(open.job) && (
              <>
                <Button icon={RefreshCw} onClick={() => repeat(open)}>
                  Repeat with today's labels
                </Button>
                <Button variant="ghost" icon={Trash2} onClick={() => void ask(open)}>
                  Delete
                </Button>
              </>
            )}
          </Details>
        )}
      </Sheet>
    </Section>
  );
}

const labelsOf = (e: Export, { label_schema }: Project) =>
  e.annotation_count == null
    ? ""
    : e.answer_count == null
      ? plural(e.annotation_count, "label")
      : labelsInWords(e.annotation_count, e.answer_count, label_schema);

const number = (n: number | null) => (n == null ? "" : <span className="num">{count(n)}</span>);

function Details({ of: e, format, children }: { of: Export; format: string; children: ReactNode }) {
  const project = useProject();
  const needsName = e.format === "coco" || e.format === "spacy";
  const code = needsName ? null : loadCode(e.format, [], project.modality);
  const facts: [string, ReactNode][] = [
    ["Format", format],
    ["Made", dateTime(e.created_at)],
    ["By", e.created_by?.name ?? "A program"],
    ["Contents", describe(e.options, project.label_schema)],
    ["Label schema", `Version ${e.schema_version}`],
    ["Items", number(e.task_count)],
    ["Labels", labelsOf(e, project)],
  ];
  return (
    <div className="space-y-5">
      {e.job && e.job.state !== "succeeded" && <JobProgress job={e.job} />}
      <div className="flex flex-wrap gap-2">{children}</div>
      <dl className="grid grid-cols-[7rem_1fr] gap-y-2 text-small">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-ink-3">{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {e.warnings.length > 0 && (
        <Notice tone="warn" title="What changed in this format">
          <ul className="mt-1 space-y-0.5">
            {e.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Notice>
      )}
      {code && (
        <div>
          <p className="mb-1.5 text-ink-2 text-small">Unpacked into a folder called labels</p>
          <Code>{code}</Code>
        </div>
      )}
      {e.canary && <Fact label="The string in every record" value={e.canary} />}
      {e.checksum && <Fact label="SHA-256 of the file" value={e.checksum} />}
    </div>
  );
}

const Fact = ({ label, value }: { label: string; value: string }) => (
  <div>
    <p className="mb-1.5 text-ink-2 text-small">{label}</p>
    <CopyField value={value} />
  </div>
);
