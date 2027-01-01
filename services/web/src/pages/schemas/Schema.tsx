/**
 * Designing one label schema: its structure at the left, how it looks while people label in the
 * middle, and the settings of what is chosen at the right. Where there is less room, the preview
 * is a view of its own, and on a phone the settings open from below.
 */
import { Pencil, Redo2, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { api } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { PHONE, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { useCan, useOrg } from "@/shell/me";
import { Button, IconButton, LoadError, type Modality, Sheet, useTitle } from "@/ui";
import { About } from "./About";
import { ClassForm } from "./ClassForm";
import { CodeView } from "./CodeView";
import { rememberedModality, rememberModality } from "./create";
import { type Designer, DesignerProvider, type Open, outsideTrial, useDesigner } from "./designer";
import { type Detail, DraftProvider, DraftSession, useDraft, useDraftState } from "./draft";
import { type Full, type Part, type Thing, titleOf } from "./edits";
import { GroupForm } from "./GroupForm";
import { Header, PublishButton, Together, type View } from "./Header";
import { Outline } from "./Outline";
import { useProjectsWith } from "./Projects";
import { QuestionForm } from "./QuestionForm";
import { RelationForm } from "./RelationForm";
import { modalityOf } from "./SchemaPicture";
import { Trial } from "./Trial";
import { Versions } from "./Versions";

const WIDE = "(min-width: 1180px)"; // room for the structure, the preview and the settings

export default function SchemaPage() {
  const { ontologyId = "" } = useParams();
  const { data, error, refetch } = api.useQuery(
    "get",
    "/ontologies/{ontology_id}",
    { params: { path: { ontology_id: ontologyId } } },
    // The draft session follows it from here on.
    { gcTime: 0, staleTime: Number.POSITIVE_INFINITY },
  );
  const org = useOrg();
  const { data: projects } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  if (error && !data) return <LoadError error={error} retry={refetch} className="pt-32" />;
  if (!data || !projects) return null;
  const using = projects.find((p) => p.ontology.ontology_id === data.id);
  return <Loaded key={data.id} detail={data} used={using?.modality} />;
}

/** What the address says is open, such as "classes/car". */
function openFrom(address: string | null, schema: Full): Open {
  const [part, ...rest] = (address ?? "").split("/");
  const id = rest.join("/");
  if (part === "group" && schema.questions.some((q) => q.group === id)) return { part, id };
  if (part === "classes" || part === "questions" || part === "relations") {
    if ((schema[part] as Thing[]).some((t) => t.id === id)) return { part, id, ids: new Set([id]) };
  }
  return null;
}

function Loaded({ detail, used }: { detail: Detail; used?: Modality }) {
  const canWrite = useCan("ontology.write");
  const [draft] = useState(() => new DraftSession(detail, !canWrite));
  useEffect(() => draft.open(), [draft]);
  const address = useAddress();
  const small = useMedia(PHONE);
  const [modality, setModality] = useState(
    () => rememberedModality(detail.id) ?? used ?? modalityOf(draft.schema),
  );
  const [open, setOpen] = useState<Open>(() => openFrom(address.one("open"), draft.schema));
  const place = open && `${open.part}/${open.id}`;
  const write = useRef(address.set);
  write.current = address.set;
  useEffect(() => {
    // Browsers refuse to change the address hundreds of times while a key is held down.
    const timer = setTimeout(() => write.current({ open: place }), 300);
    return () => clearTimeout(timer);
  }, [place]);
  const designer = useMemo<Designer>(
    () => ({
      modality,
      open,
      small,
      show: (part, id, ids) =>
        setOpen(part === "group" ? { part, id } : { part, id, ids: new Set(ids ?? [id]) }),
      close: () => setOpen(null),
    }),
    [modality, open, small],
  );
  return (
    <DraftProvider value={draft}>
      <DesignerProvider value={designer}>
        <Frame
          onModality={(next) => {
            rememberModality(detail.id, next);
            setModality(next);
          }}
        />
      </DesignerProvider>
    </DraftProvider>
  );
}

function Frame({ onModality }: { onModality: (modality: Modality) => void }) {
  const draft = useDraft();
  const { one, set } = useAddress();
  const wide = useMedia(WIDE);
  const { small } = useDesigner();
  const canUndo = useDraftState((s) => s.canUndo);
  const canRedo = useDraftState((s) => s.canRedo);
  const asked = (one("view") ?? "design") as View;
  const view = wide && asked === "preview" ? "design" : asked;
  const designing = view === "design" || view === "preview";
  const name = useDraftState((s) => s.detail.name);
  useTitle(name);
  useShortcuts([
    {
      keys: "mod+z",
      label: "Undo",
      group: "Label schema",
      inFields: true,
      repeat: true,
      when: () => outsideTrial() && designing,
      run: () => draft.undo(),
    },
    {
      keys: ["mod+shift+z", "mod+y"],
      label: "Redo",
      group: "Label schema",
      inFields: true,
      repeat: true,
      when: () => outsideTrial() && designing,
      run: () => draft.redo(),
    },
  ]);
  const onView = (v: View) => set({ view: v === "design" ? null : v }, { push: true });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Header view={view} onView={onView} wide={wide} />
      <Together />
      {view === "versions" ? (
        <Versions onDesign={() => onView("design")} />
      ) : view === "code" ? (
        <CodeView />
      ) : (
        <Design view={view} wide={wide} onModality={onModality} />
      )}
      {small && !draft.readOnly && designing && (
        <div className="flex shrink-0 items-center gap-1 border-t px-3 py-2">
          <IconButton icon={Undo2} label="Undo" disabled={!canUndo} onClick={() => draft.undo()} />
          <IconButton icon={Redo2} label="Redo" disabled={!canRedo} onClick={() => draft.redo()} />
          <span className="flex-1" />
          <PublishButton onClick={() => onView("versions")} />
        </div>
      )}
    </div>
  );
}

function Design({
  view,
  wide,
  onModality,
}: {
  view: "design" | "preview";
  wide: boolean;
  onModality: (modality: Modality) => void;
}) {
  const draft = useDraft();
  const schema = useDraftState((s) => s.schema);
  const detail = useDraftState((s) => s.detail);
  const designer = useDesigner();
  const onLanes = useMemo(
    () =>
      draft.readOnly
        ? undefined
        : (lanes: NonNullable<Full["lanes"]>) => draft.change((s) => ({ ...s, lanes })),
    [draft],
  );
  const { open, close, modality, small } = designer;
  const { projects } = useProjectsWith(detail);
  const [large, setLarge] = useState(false);
  const [choosing, setChoosing] = useState(false);
  // What somebody touches in the preview is chosen, but does not cover the preview.
  const [quiet, setQuiet] = useState(view === "preview");
  const loud = useMemo<Designer>(
    () => ({
      ...designer,
      show: (...where) => {
        setQuiet(false);
        designer.show(...where);
      },
    }),
    [designer],
  );
  useShortcuts(
    [
      {
        keys: "escape",
        label: "Back to the schema",
        group: "Label schema",
        run: () => setLarge(false),
      },
    ],
    large,
  );
  const chosen = open && open.part !== "group" ? { part: open.part, id: open.id } : undefined;
  const thing = chosen && (schema[chosen.part] as Thing[]).find((t) => t.id === chosen.id);
  const preview = (
    <Trial
      schema={schema}
      modality={modality}
      projects={projects}
      open={chosen}
      onPick={(part, id) => {
        if (open?.part === part && open.id === id) return;
        setQuiet(true);
        designer.show(part, id);
      }}
      onLanes={onLanes}
      onModality={onModality}
      large={large}
      onLarge={wide ? setLarge : undefined}
      className={cn(
        large ? "absolute inset-0 z-10" : wide ? "mb-2.5 rounded-md" : "h-full",
        small && thing && "[&>footer]:h-14",
      )}
    />
  );

  return (
    <DesignerProvider value={loud}>
      {wide ? (
        <div className="relative grid min-h-0 flex-1 grid-cols-[16.5rem_minmax(0,1fr)_21.5rem]">
          <Outline onChoosing={setChoosing} />
          {preview}
          <Inspector />
        </div>
      ) : view === "preview" ? (
        <div className="relative min-h-0 flex-1">
          {preview}
          {thing && (
            <Button
              icon={Pencil}
              size="sm"
              onClick={() => setQuiet(false)}
              className="absolute right-13 bottom-1.5 z-10 max-w-[55%] max-sm:right-14"
            >
              <span className="truncate">Change {titleOf(thing) || "it"}</span>
            </Button>
          )}
          <Below open={!!thing && !quiet} onClose={() => setQuiet(true)} />
        </div>
      ) : small ? (
        <>
          <Outline onChoosing={setChoosing} className="flex-1" />
          <Below open={!!open && !choosing} onClose={close} />
        </>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(20rem,1.35fr)]">
          <Outline onChoosing={setChoosing} className="border-r" />
          <Inspector />
        </div>
      )}
    </DesignerProvider>
  );
}

/** The settings of what is chosen, or of the schema as a whole. */
function Inspector() {
  const { open } = useDesigner();
  return (
    <div className="min-h-0 min-w-0 overflow-y-auto pb-6">
      {open ? <Settings open={open} /> : <About />}
    </div>
  );
}

/** The settings where they have no place next to the rest. */
function Below({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { open: chosen } = useDesigner();
  const what = chosen?.part ?? "classes";
  const many = chosen && chosen.part !== "group" && chosen.ids.size > 1;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={many ? "Several at once" : NAME[what]}
    >
      <div className="-mx-4 -mt-3">{chosen && <Settings open={chosen} />}</div>
    </Sheet>
  );
}
const NAME: Record<Part | "group", string> = {
  classes: "Class",
  questions: "Question",
  relations: "Relation",
  group: "Group of questions",
};

function Settings({ open }: { open: NonNullable<Open> }) {
  const draft = useDraft();
  return (
    <fieldset disabled={draft.readOnly} className="min-w-0">
      {open.part === "classes" ? (
        <ClassForm key={open.id} ids={open.ids} />
      ) : open.part === "questions" ? (
        <QuestionForm key={open.id} ids={open.ids} />
      ) : open.part === "relations" ? (
        <RelationForm ids={open.ids} />
      ) : (
        <GroupForm id={open.id} />
      )}
    </fieldset>
  );
}
