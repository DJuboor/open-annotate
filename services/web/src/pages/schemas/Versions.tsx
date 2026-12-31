/** All versions of a label schema: what is not published yet, what is in use, and what was before. */
import { ChevronRight, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { saveFile } from "@/lib/save";
import { useCan } from "@/shell/me";
import {
  Ago,
  Badge,
  Button,
  ButtonLink,
  Empty,
  LoadError,
  Menu,
  messageOf,
  Notice,
  Section,
  Select,
  Spinner,
  toast,
  toastError,
} from "@/ui";
import { ChangeList } from "./Changes";
import { Contents, sizeOf } from "./contents";
import { useDesigner } from "./designer";
import { useDraft, useDraftState } from "./draft";
import { complete } from "./edits";
import { usePending } from "./Header";
import { ProjectRows, useProjectsWith } from "./Projects";
import { Unpublished } from "./Publish";
import { SchemaPicture } from "./SchemaPicture";

type Version = Schemas["VersionOut"];

export function Versions({ onDesign }: { onDesign: () => void }) {
  const draft = useDraft();
  const detail = useDraftState((s) => s.detail);
  const pending = usePending();
  const { one, set } = useAddress();
  const { data, error, refetch } = api.useQuery("get", "/ontologies/{ontology_id}/versions", {
    params: { path: { ontology_id: detail.id } },
  });
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return null;
  const [latest, ...earlier] = data;
  const open = one("version");
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 pt-4 pb-16 sm:px-8">
        {pending && !draft.readOnly && <Unpublished onDesign={onDesign} />}
        {!latest && (!pending || draft.readOnly) && (
          <Empty
            title="Nothing is published yet"
            action={<Button onClick={onDesign}>Go to the draft</Button>}
          >
            Each time you publish, what people label with is kept here, and labels always say which
            version they were made with.
          </Empty>
        )}
        {latest && (
          <Section title={<span className="num">Version {latest.version} is published</span>}>
            <Latest version={latest} versions={data} onDesign={onDesign} />
          </Section>
        )}
        {earlier.length > 0 && (
          <Section title="Earlier versions">
            <ul>
              {earlier.map((v) => (
                <Earlier
                  key={v.id}
                  version={v}
                  versions={data}
                  open={String(v.version) === open}
                  onOpen={(on) => set({ version: on ? String(v.version) : null })}
                  onDesign={onDesign}
                />
              ))}
            </ul>
          </Section>
        )}
      </div>
    </div>
  );
}

const madeBy = (v: Version) => (
  <>
    <Ago value={v.created_at} />
    {v.created_by && ` by ${v.created_by.name}`}
  </>
);

/** Reading it, taking it along, and going back to it. */
function Actions({ version: v, onDesign }: { version: Version; onDesign: () => void }) {
  const draft = useDraft();
  const detail = useDraftState((s) => s.detail);
  const current = v.version === detail.latest_version && !detail.has_draft;
  const save = async (format: "yaml" | "json") => {
    try {
      const { data } = await http.GET("/ontologies/{ontology_id}/code", {
        params: { path: { ontology_id: detail.id }, query: { format, version: v.version } },
        parseAs: "text",
      });
      saveFile(`${detail.name} version ${v.version}.${format}`, data as string);
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <div className="flex flex-wrap gap-2">
      {!draft.readOnly && !current && (
        <Button
          size="sm"
          onClick={() => {
            draft.change(() => complete(v.label_schema));
            onDesign();
            toast(`The draft is what version ${v.version} was`, draft.undoLast);
          }}
        >
          Start a draft from it
        </Button>
      )}
      <Menu
        trigger={
          <Button size="sm" icon={Download}>
            Download
          </Button>
        }
        items={[
          { label: "As YAML", onSelect: () => void save("yaml") },
          { label: "As JSON", onSelect: () => void save("json") },
        ]}
      />
    </div>
  );
}

function Latest({
  version: v,
  versions,
  onDesign,
}: {
  version: Version;
  versions: Version[];
  onDesign: () => void;
}) {
  const { modality } = useDesigner();
  const detail = useDraftState((s) => s.detail);
  const canCreate = useCan("project.create");
  const { projects, hidden } = useProjectsWith(detail);
  return (
    <>
      <div className="grid gap-x-8 gap-y-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <SchemaPicture schema={v.label_schema} modality={modality} className="w-full" />
        <div className="min-w-0">
          <p className="text-body">{sizeOf(v.label_schema)}</p>
          {v.note && <p className="mt-1.5 text-pretty text-body text-ink-2">{v.note}</p>}
          <p className="mt-1.5 mb-4 text-ink-3 text-small">Published {madeBy(v)}</p>
          <Actions version={v} onDesign={onDesign} />
          <div className="mt-7 mb-2 flex items-center gap-3">
            <h3 className="flex-1 font-[620] text-body">Projects with this schema</h3>
            {canCreate && (
              <ButtonLink size="sm" to={`/projects/new?schema=${detail.id}`}>
                New project with it
              </ButtonLink>
            )}
          </div>
          {detail.project_count ? (
            <ProjectRows projects={projects} hidden={hidden} latest={v} />
          ) : (
            <p className="text-ink-3 text-small">No project labels with it yet.</p>
          )}
        </div>
      </div>
      <More title="What is in it">
        <Contents schema={v.label_schema} />
      </More>
      {versions.length > 1 && (
        <More title="What changed">
          <Compare versions={versions.map((o) => o.version)} chosen={v.version} id={detail.id} />
        </More>
      )}
    </>
  );
}

function More({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4 border-t pt-1 first-of-type:mt-8">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full items-center gap-2 rounded-xs text-left font-[620] text-body"
        >
          <span className="flex-1">{title}</span>
          <ChevronRight
            aria-hidden
            className={cn("size-4 text-ink-3 transition-transform", open && "rotate-90")}
          />
        </button>
      </h3>
      {open && <div className="pt-1 pb-4">{children}</div>}
    </div>
  );
}

function Earlier({
  version: v,
  versions,
  open,
  onOpen,
  onDesign,
}: {
  version: Version;
  versions: Version[];
  open: boolean;
  onOpen: (open: boolean) => void;
  onDesign: () => void;
}) {
  const id = useDraftState((s) => s.detail.id);
  const { modality } = useDesigner();
  const box = useRef<HTMLLIElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only for the one that the address names
  useEffect(() => {
    if (open) box.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <li ref={box} className="border-t">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onOpen(!open)}
        className="flex min-h-14 w-full items-center gap-4 py-2 text-left"
      >
        <span className="num w-20 shrink-0 font-[580] text-body">Version {v.version}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body">{v.note || sizeOf(v.label_schema)}</span>
          <span className="block truncate text-ink-3 text-small">{madeBy(v)}</span>
        </span>
        {v.project_count > 0 && <Badge>{plural(v.project_count, "project")}</Badge>}
        <ChevronRight
          aria-hidden
          className={cn("size-4 shrink-0 text-ink-3 transition-transform", open && "rotate-90")}
        />
      </button>
      {open && (
        <div className="grid gap-x-8 gap-y-6 pt-2 pb-10 md:grid-cols-[17rem_minmax(0,1fr)]">
          <div>
            <SchemaPicture schema={v.label_schema} modality={modality} className="mb-4 w-full" />
            <Actions version={v} onDesign={onDesign} />
          </div>
          <div className="min-w-0 space-y-8">
            <Compare versions={versions.map((o) => o.version)} chosen={v.version} id={id} />
            <Contents schema={v.label_schema} />
          </div>
        </div>
      )}
    </li>
  );
}

function Compare({ versions, chosen, id }: { versions: number[]; chosen: number; id: string }) {
  const [other, setOther] = useState(
    String(versions.find((v) => v < chosen) ?? versions.find((v) => v > chosen)),
  );
  const { data, error } = api.useQuery("get", "/ontologies/{ontology_id}/changes", {
    params: { path: { ontology_id: id }, query: { before: Number(other), after: chosen } },
  });
  return (
    <div>
      <div className="mb-3 flex items-center gap-2.5 text-ink-2 text-small">
        Compared with
        <Select
          size="sm"
          aria-label="Compared with"
          className="w-auto"
          value={other}
          onChange={setOther}
          options={versions
            .filter((v) => v !== chosen)
            .map((v) => ({ value: String(v), label: `Version ${v}` }))}
        />
      </div>
      {error ? (
        <Notice tone="bad">{messageOf(error)}</Notice>
      ) : !data ? (
        <Spinner className="text-ink-3" />
      ) : data.length ? (
        <ChangeList changes={data} />
      ) : (
        <p className="text-body text-ink-2">They are the same.</p>
      )}
    </div>
  );
}
