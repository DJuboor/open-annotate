/** Starting a label schema: from a template, from something pasted, from one of their own, or empty. */
import {
  ClipboardPaste,
  Copy,
  FilePlus2,
  Import,
  LayoutGrid,
  type LucideIcon,
  Plus,
  SearchX,
} from "lucide-react";
import { useEffect } from "react";
import { Link, useNavigate } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { useShortcuts } from "@/lib/shortcuts";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  Empty,
  LoadError,
  Menu,
  MODALITIES,
  type Modality,
  Page,
  SearchInput,
  Segmented,
  toastError,
  Waiting,
} from "@/ui";
import { TILES } from "../projects/Tile";
import { Contents, sizeOf } from "./contents";
import { contentsOf, useCreate } from "./create";
import { complete } from "./edits";
import { Paste } from "./Paste";
import { useUses } from "./Projects";
import { SchemaTile, TileSkeletons } from "./Tile";
import { Trial } from "./Trial";

type Template = Schemas["SchemaTemplate"];
const BACK = { to: "/schemas/new", label: "New label schema" };

// What most people come for stands first.
const USUAL = ["object-detection", "instance-segmentation", "image-classification"];
const rank = ({ id, modality }: Template) =>
  Object.keys(MODALITIES).indexOf(modality) -
  (USUAL.includes(id) ? 1 / (USUAL.indexOf(id) + 2) : 0);

export default function NewSchema() {
  const { one } = useAddress();
  const allowed = useCan("ontology.write");
  const {
    data: templates,
    error,
    refetch,
  } = api.useQuery(
    "get",
    "/schema-templates",
    {},
    {
      staleTime: Number.POSITIVE_INFINITY,
    },
  );
  const template = templates?.find((t) => t.id === one("template"));

  if (!allowed) {
    return (
      <Page title="New label schema" back={{ to: "/schemas", label: "Label schemas" }}>
        <Empty title="You cannot make label schemas">
          Your role does not let you. Ask somebody who manages your organization to change it.
        </Empty>
      </Page>
    );
  }
  if (template) return <TemplatePage template={template} />;
  if (one("from") === "paste") {
    return (
      <Page title="Paste a list or open a file" back={BACK}>
        <Paste />
      </Page>
    );
  }
  if (one("from") === "own") {
    return (
      <Page title="Copy one of yours" back={BACK}>
        <Own />
      </Page>
    );
  }
  return <Templates templates={templates?.filter((t) => !t.talk)} error={error} retry={refetch} />;
}

interface Way {
  icon: LucideIcon;
  title: string;
  note: string;
  to?: string;
  run?: () => void;
}

function useWays(): { ways: Way[]; creating: boolean } {
  const { create, creating } = useCreate();
  const canImport = [useCan("project.create"), useCan("data.write")].every(Boolean);
  const ways: (Way | false)[] = [
    {
      icon: FilePlus2,
      title: "Start empty",
      note: "Write the classes and questions yourself.",
      run: () => void create("New label schema", {}),
    },
    {
      icon: ClipboardPaste,
      title: "Paste a list or open a file",
      note: "Names, COCO, YOLO, Label Studio, or a schema as YAML or JSON.",
      to: "?from=paste",
    },
    {
      icon: Copy,
      title: "Copy one of yours",
      note: "The copy is on its own from then on.",
      to: "?from=own",
    },
    canImport && {
      icon: Import,
      title: "Bring a project from another tool",
      note: "Its schema comes along with the data and labels.",
      to: "/projects/import",
    },
  ];
  return { ways: ways.filter((w): w is Way => !!w), creating };
}

function Templates({
  templates,
  error,
  retry,
}: {
  templates: Template[] | undefined;
  error: unknown;
  retry: () => void;
}) {
  const { one, set } = useAddress();
  const go = useNavigate();
  const { ways, creating } = useWays();
  const kind = one("data") as Modality | null;
  const query = one("q") ?? "";
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = templates
    ?.filter((t) => {
      const text = `${t.name} ${t.description} ${MODALITIES[t.modality].name}`.toLowerCase();
      return (!kind || t.modality === kind) && words.every((w) => text.includes(w));
    })
    .sort((a, b) => rank(a) - rank(b));
  useShortcuts([
    {
      keys: "/",
      label: "Search templates",
      group: "Label schemas",
      run: () => document.getElementById("search")?.focus(),
    },
  ]);
  return (
    <Page
      title="New label schema"
      back={{ to: "/schemas", label: "Label schemas" }}
      actions={
        <span className="xl:hidden">
          <Menu
            trigger={
              <Button loading={creating}>
                <Plus className="size-4 max-sm:hidden" aria-hidden />
                <span className="max-sm:hidden">Without a template</span>
                <span className="sm:hidden">Other ways</span>
              </Button>
            }
            items={ways.map((w) => ({
              label: w.title,
              icon: w.icon,
              onSelect: () => (w.to ? go(w.to) : w.run?.()),
            }))}
          />
        </span>
      }
    >
      <div className="gap-12 xl:grid xl:grid-cols-[minmax(0,1fr)_16.5rem]">
        <div className="min-w-0">
          <div className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-3">
            <div className="scroll-x -mx-4 overflow-x-auto px-4 sm:-mx-8 sm:px-8 lg:mx-0 lg:px-0">
              <Segmented
                aria-label="Kind of data"
                value={kind ?? "all"}
                onChange={(k) => set({ data: k === "all" ? null : k })}
                options={[
                  { value: "all", label: "All" },
                  ...(Object.keys(MODALITIES) as Modality[]).map((m) => {
                    const { icon: Icon, name } = MODALITIES[m];
                    return {
                      value: m,
                      label: (
                        <>
                          <Icon aria-hidden className="max-2xl:hidden" />
                          {name}
                        </>
                      ),
                    };
                  }),
                ]}
              />
            </div>
            <SearchInput
              id="search"
              placeholder="Search templates"
              value={query}
              onChange={(q) => set({ q })}
              className="max-sm:hidden"
            />
          </div>
          {error && !templates ? (
            <LoadError error={error} retry={retry} />
          ) : !found ? (
            <Waiting>
              <TileSkeletons />
            </Waiting>
          ) : found.length ? (
            <ul className={TILES}>
              {found.map((t) => {
                const { classes, questions } = complete(t.label_schema);
                return (
                  <SchemaTile
                    key={t.id}
                    name={t.name}
                    to={`?template=${t.id}`}
                    schema={t.label_schema}
                    modality={t.modality}
                    size={{ classes: classes.length, questions: questions.length }}
                  />
                );
              })}
            </ul>
          ) : (
            <Empty
              icon={SearchX}
              title={query ? `No template for “${query}”` : "No template for this kind of data"}
              action={
                <Button icon={LayoutGrid} onClick={() => set({ q: null, data: null })}>
                  Show all templates
                </Button>
              }
            />
          )}
        </div>
        <aside className="sticky top-8 self-start max-xl:hidden">
          <h2 className="mb-3 flex h-8.5 items-center font-[620] text-body">Without a template</h2>
          <ul className="-mx-3 space-y-0.5">
            {ways.map(({ icon: Icon, title, note, to, run }) => {
              const look =
                "flex w-full gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-60";
              const inside = (
                <>
                  <Icon className="mt-0.5 size-4.5 shrink-0 text-ink-3" aria-hidden />
                  <span>
                    <span className="block font-[580] text-body">{title}</span>
                    <span className="block text-pretty text-ink-3 text-small">{note}</span>
                  </span>
                </>
              );
              return (
                <li key={title}>
                  {to ? (
                    <Link to={to} className={look}>
                      {inside}
                    </Link>
                  ) : (
                    <button type="button" onClick={run} disabled={creating} className={look}>
                      {inside}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </aside>
      </div>
    </Page>
  );
}

/** One template, to try before using it. */
function TemplatePage({ template }: { template: Template }) {
  const { create, creating } = useCreate();
  const { name, description, modality, label_schema: schema } = template;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a template starts at its top
  useEffect(() => {
    document.querySelector("[data-scroll]")?.scrollTo(0, 0);
  }, [template.id]);
  const use = (
    <Button
      variant="primary"
      size="lg"
      loading={creating}
      onClick={() => create(name, schema, { modality, description })}
      className="max-sm:w-full"
    >
      Use this template
    </Button>
  );
  return (
    <Page
      title={name}
      back={{ to: "/schemas/new", label: "Templates" }}
      description={description}
      actions={<span className="max-sm:hidden">{use}</span>}
    >
      <Trial
        schema={schema}
        modality={modality}
        className="mb-12 h-[min(44rem,72dvh)] rounded-lg max-sm:-mx-4 max-sm:mb-8 max-sm:h-[34rem] max-sm:rounded-none"
      />
      <h2 className="mb-5 font-[640] text-heading">
        What is in it <span className="num ml-2 font-[480] text-ink-3">{sizeOf(schema)}</span>
      </h2>
      <Contents schema={schema} />
      <div className="sticky bottom-[calc(5.5rem+env(safe-area-inset-bottom))] mt-8 max-md:bottom-0 sm:hidden">
        {use}
      </div>
    </Page>
  );
}

function Own() {
  const org = useOrg();
  const { create, creating } = useCreate();
  const usesOf = useUses();
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/ontologies", {
    params: { path: { org_id: org.id } },
  });
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) {
    return (
      <Waiting>
        <TileSkeletons />
      </Waiting>
    );
  }
  if (!data.length) return <Empty title="There are no label schemas to copy yet" />;
  return (
    <ul className={TILES}>
      {data.map((o) => {
        const { modality, photo } = usesOf(o.id);
        return (
          <SchemaTile
            key={o.id}
            name={o.name}
            onClick={() =>
              !creating &&
              void contentsOf(o.id).then(
                (schema) =>
                  create(`Copy of ${o.name}`, schema, { modality, description: o.description }),
                toastError,
              )
            }
            schema={o.beginning}
            modality={modality}
            photo={photo}
            size={{ classes: o.class_count, questions: o.question_count }}
          />
        );
      })}
    </ul>
  );
}
