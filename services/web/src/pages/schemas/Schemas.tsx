/** All label schemas of the organization, each with a picture of what it asks for. */
import {
  BookMarked,
  Copy,
  Ellipsis,
  FolderPlus,
  LayoutGrid,
  List,
  Plus,
  SearchX,
  Trash2,
} from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useCan, useOrg } from "@/shell/me";
import {
  Ago,
  Badge,
  Button,
  ButtonLink,
  type Column,
  DataTable,
  Empty,
  FilterBar,
  IconButton,
  LoadError,
  Menu,
  MODALITIES,
  type Modality,
  Page,
  RowActions,
  SearchInput,
  Segmented,
  Select,
  toastError,
  toggled,
  Waiting,
} from "@/ui";
import { TILES } from "../projects/Tile";
import { contentsOf, deleteSchema, useCreate } from "./create";
import { useUses } from "./Projects";
import { modalityOf, SchemaPicture } from "./SchemaPicture";
import { SchemaTile, TileSkeletons, UsedBy } from "./Tile";

type Row = Schemas["OntologyOut"] & {
  modality: Modality;
  photo?: string | null;
  projects: Schemas["ProjectOut"][];
};

const sorts = {
  changed: "Changed last",
  name: "Name",
  classes: "Classes",
  questions: "Questions",
  projects: "Projects",
};

export default function SchemaList() {
  const org = useOrg();
  const canWrite = useCan("ontology.write");
  const { one, many, set } = useAddress();
  const go = useNavigate();
  const { create } = useCreate();
  const usesOf = useUses();
  const query = one("q") ?? "";
  const kinds = many("kind") as Modality[];
  const asList = one("view") === "list";
  const sort = { column: one("sort") ?? "changed", descending: one("order") !== "up" };
  // The server looks at all classes of a schema. The list has only the first few of each.
  const { data, error, refetch } = api.useQuery(
    "get",
    "/orgs/{org_id}/ontologies",
    { params: { path: { org_id: org.id }, query: query.trim() ? { q: query } : {} } },
    { placeholderData: (before) => before },
  );
  useShortcuts([
    {
      keys: "/",
      label: "Search",
      group: "Label schemas",
      run: () => document.getElementById("search")?.focus(),
    },
    ...(canWrite
      ? [
          {
            keys: "n",
            label: "New label schema",
            group: "Label schemas",
            run: () => go("/schemas/new"),
          },
        ]
      : []),
  ]);

  const all = (data ?? []).map((row) => {
    const uses = usesOf(row.id);
    return { ...row, ...uses, modality: uses.modality ?? modalityOf(row.beginning) };
  });
  const value =
    {
      name: (r: Row) => r.name.toLowerCase(),
      changed: (r: Row) => r.updated_at,
      classes: (r: Row) => r.class_count,
      questions: (r: Row) => r.question_count,
      projects: (r: Row) => r.project_count,
    }[sort.column] ?? ((r: Row) => r.updated_at);
  const sign = sort.descending ? -1 : 1;
  const rows = all
    .filter((r) => !kinds.length || kinds.includes(r.modality))
    .sort((a, b) => (value(a) < value(b) ? -sign : value(a) > value(b) ? sign : 0));

  const more = canWrite
    ? (r: Row) => (
        <Menu
          trigger={<IconButton icon={Ellipsis} size="sm" label={`More for ${r.name}`} />}
          items={[
            {
              label: "Make a copy",
              icon: Copy,
              onSelect: () =>
                void contentsOf(r.id).then(
                  (schema) =>
                    create(`Copy of ${r.name}`, schema, {
                      modality: r.modality,
                      description: r.description,
                    }),
                  toastError,
                ),
            },
            r.latest_version > 0 && {
              label: "New project with it",
              icon: FolderPlus,
              onSelect: () => go(`/projects/new?schema=${r.id}`),
            },
            "line",
            {
              label: "Delete",
              icon: Trash2,
              danger: true,
              onSelect: () => void deleteSchema(r),
            },
          ]}
        />
      )
    : null;
  const none = data?.length === 0 && !query.trim();
  const make = canWrite && (
    <ButtonLink to="/schemas/new" variant="primary" icon={Plus} aria-label="New label schema">
      <span>
        New<span className="max-sm:hidden"> label schema</span>
      </span>
    </ButtonLink>
  );
  const nothing = (
    <Empty
      icon={SearchX}
      title={query ? `Nothing found for “${query}”` : "No label schema for this kind of data"}
      action={<Button onClick={() => set({ q: null, kind: null })}>Show all label schemas</Button>}
    />
  );
  return (
    <Page title="Label schemas" actions={!none && make}>
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : none ? (
        <Empty icon={BookMarked} title="No label schemas yet" action={make}>
          A label schema says what people mark and which questions they answer. Every project labels
          with one.
        </Empty>
      ) : (
        <>
          <div className="mb-6 flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <FilterBar
                filters={[
                  {
                    id: "kind",
                    name: "Kind of data",
                    value: kinds.length ? kinds.map((k) => MODALITIES[k].name).join(", ") : null,
                    onClear: () => set({ kind: null }),
                    choices: {
                      options: (Object.keys(MODALITIES) as Modality[])
                        .filter((k) => all.some((r) => r.modality === k))
                        .map((k) => ({ value: k, text: MODALITIES[k].name })),
                      chosen: kinds,
                      many: true,
                      onPick: (kind) => set({ kind: toggled(kinds, kind) }),
                    },
                  },
                ]}
              >
                <SearchInput
                  id="search"
                  placeholder="Search label schemas"
                  value={query}
                  onChange={(q) => set({ q })}
                />
              </FilterBar>
            </div>
            {!asList && (
              <Select
                size="sm"
                aria-label="Order"
                className="w-auto max-sm:hidden"
                value={sort.column}
                onChange={(column) =>
                  set({
                    sort: column === "changed" ? null : column,
                    order: column === "name" ? "up" : null,
                  })
                }
                options={Object.entries(sorts).map(([value, label]) => ({ value, label }))}
              />
            )}
            <Segmented
              aria-label="How they are shown"
              className="max-sm:hidden"
              value={asList ? "list" : "tiles"}
              onChange={(v) => set({ view: v === "list" ? "list" : null })}
              options={[
                { value: "tiles", label: <LayoutGrid aria-label="Tiles" />, title: "Tiles" },
                { value: "list", label: <List aria-label="List" />, title: "List" },
              ]}
            />
          </div>
          {!data ? (
            <Waiting>
              <TileSkeletons />
            </Waiting>
          ) : asList ? (
            <DataTable
              label="Label schemas"
              rows={rows}
              columns={columns(more)}
              rowKey={(r) => r.id}
              to={(r) => `/schemas/${r.id}`}
              rowHeight={68}
              sort={sort}
              onSort={({ column, descending }) =>
                set({ sort: column, order: descending ? null : "up" })
              }
              empty={nothing}
            />
          ) : rows.length ? (
            <ul className={TILES}>
              {rows.map((r) => (
                <SchemaTile
                  key={r.id}
                  name={r.name}
                  to={`/schemas/${r.id}`}
                  schema={r.beginning}
                  modality={r.modality}
                  photo={r.photo}
                  badge={<Draft of={r} />}
                  size={{ classes: r.class_count, questions: r.question_count }}
                  actions={more?.(r)}
                >
                  <UsedBy projects={r.projects} total={r.project_count} />
                </SchemaTile>
              ))}
            </ul>
          ) : (
            nothing
          )}
        </>
      )}
    </Page>
  );
}

/** What is not published yet. */
const Draft = ({ of }: { of: Row }) =>
  of.has_draft ? <Badge>{of.latest_version ? "New draft" : "Draft"}</Badge> : null;

const columns = (more: ((r: Row) => ReactNode) | null): Column<Row>[] => [
  {
    id: "name",
    header: "Name",
    width: "minmax(16rem,1.4fr)",
    sortable: true,
    cell: (r) => (
      <span className="flex min-w-0 items-center gap-3.5">
        <SchemaPicture
          schema={r.beginning}
          modality={r.modality}
          photo={r.photo}
          className="w-18 shrink-0 rounded-[9px]"
        />
        <span className="min-w-0">
          <span className="block truncate font-[600] text-body">{r.name}</span>
          {r.description && (
            <span className="block truncate text-ink-3 text-small">{r.description}</span>
          )}
        </span>
      </span>
    ),
  },
  {
    id: "classes",
    header: "Classes",
    width: "5rem",
    align: "right",
    sortable: true,
    cell: (r) => count(r.class_count),
  },
  {
    id: "questions",
    header: "Questions",
    width: "6rem",
    align: "right",
    sortable: true,
    cell: (r) => count(r.question_count),
  },
  {
    id: "projects",
    header: "Used by",
    width: "minmax(9rem,0.8fr)",
    sortable: true,
    cell: (r) => (
      <span className="flex min-w-0 items-center gap-2">
        <UsedBy projects={r.projects} total={r.project_count} />
      </span>
    ),
  },
  {
    id: "version",
    header: "Version",
    width: "8.5rem",
    cell: (r) => (
      <span className="flex items-center gap-2">
        {r.latest_version > 0 && <span className="num">{r.latest_version}</span>}
        <Draft of={r} />
      </span>
    ),
  },
  {
    id: "changed",
    header: "Changed",
    width: "7rem",
    sortable: true,
    cell: (r) => <Ago value={r.updated_at} />,
  },
  ...(more
    ? [
        {
          id: "actions",
          header: "",
          width: "2rem",
          cell: (r: Row) => <RowActions>{more(r)}</RowActions>,
        },
      ]
    : []),
];
