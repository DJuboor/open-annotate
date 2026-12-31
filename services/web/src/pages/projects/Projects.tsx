/** All projects, shown with their own data: how far they are, who works on them, what is late. */
import { Archive, FolderKanban, Import, LayoutGrid, List, Plus, SearchX } from "lucide-react";
import { useNavigate } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, percent, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useCan, useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  ButtonLink,
  type Column,
  Cover,
  confirm,
  DataTable,
  Empty,
  FilterBar,
  LoadError,
  MODALITIES,
  type Modality,
  Page,
  SearchInput,
  Segmented,
  type Sort,
  StateBar,
  toast,
  toggled,
  Waiting,
} from "@/ui";
import { DropToBegin } from "./DropToBegin";
import { aboutDays, willBeLate } from "./dates";
import { aboutSamples, useDeleteProjects } from "./deleting";
import { Due, Faces } from "./parts";
import { ProjectTile, TILES, TileSkeletons } from "./Tile";

type Project = Schemas["ProjectOut"];

const share = ({ progress: { done, total } }: Project) => (total ? done / total : 0);
const isOpen = ({ progress: { todo, review } }: Project) => todo + review > 0;

const ORDER: Record<string, (p: Project) => string | number> = {
  name: (p) => p.name.toLowerCase(),
  progress: share,
  due: (p) => p.due_at ?? "9999",
  activity: (p) => p.last_activity_at ?? p.created_at,
};

function sorted(projects: Project[], { column, descending }: Sort): Project[] {
  const key = ORDER[column] ?? ORDER.activity!;
  const sign = descending ? -1 : 1;
  return projects.toSorted((a, b) => {
    const [x, y] = [key(a), key(b)];
    return x === y ? 0 : x < y ? -sign : sign;
  });
}

const COLUMNS: Column<Project>[] = [
  {
    id: "name",
    header: "Name",
    width: "minmax(14rem,3fr)",
    sortable: true,
    cell: (p) => (
      <span className="flex min-w-0 items-center gap-3.5">
        <Cover
          looks={p.covers}
          modality={p.modality}
          room={1}
          className="h-11 w-15 rounded-[9px] max-sm:size-11"
        />
        <span className="min-w-0">
          <span className="block truncate font-[600] text-body">{p.name}</span>
          {p.description && (
            <span className="block truncate text-ink-3 text-small">{p.description}</span>
          )}
        </span>
      </span>
    ),
  },
  {
    id: "progress",
    header: "Done",
    width: "minmax(11rem,2fr)",
    sortable: true,
    phone: "bare",
    cell: ({ progress }) =>
      progress.total ? (
        <span className="flex w-full items-center gap-3 max-sm:w-[calc(100vw-2.75rem)]">
          <StateBar progress={progress} className="h-1.5 flex-1" />
          <span className="num w-10 text-right font-[560]">
            {percent(progress.done / progress.total)}
          </span>
        </span>
      ) : (
        <span className="text-ink-3">No data yet</span>
      ),
  },
  {
    id: "open",
    header: "Left",
    width: "5rem",
    align: "right",
    phone: "hidden",
    cell: ({ progress }) => count(progress.todo + progress.review),
  },
  {
    id: "people",
    header: "Worked on it lately",
    width: "9rem",
    phone: "hidden",
    cell: (p) => <Faces people={p.people} total={p.people_count} />,
  },
  {
    id: "due",
    header: "Due",
    width: "13rem",
    sortable: true,
    phone: "aside",
    cell: (p) => (
      <span className="min-w-0 max-sm:text-right">
        {(p.due_at || !p.priority) && <Due at={p.due_at} open={isOpen(p)} />}
        {willBeLate(p) > 0 && (
          <span className="block text-ink-3 text-small first-letter:uppercase">
            {aboutDays(willBeLate(p))} late<span className="max-sm:hidden"> at this pace</span>
          </span>
        )}
        {p.priority !== 0 && (
          <span className="num block text-ink-3">Priority {count(p.priority)}</span>
        )}
      </span>
    ),
  },
  {
    id: "activity",
    header: "Last work",
    width: "7rem",
    sortable: true,
    phone: "hidden",
    cell: (p) => <Ago value={p.last_activity_at} />,
  },
];

export default function Projects() {
  const org = useOrg();
  const canCreate = useCan("project.create");
  const seesAll = useCan("projects.all");
  const canImport = useCan("data.write") && canCreate;
  const { one, many, set } = useAddress();
  const go = useNavigate();
  const archived = one("archived") === "1";
  const asList = one("view") === "list";
  const q = one("q") ?? "";
  const kinds = many("kind") as Modality[];
  const [column = "activity", direction] = (one("sort") ?? "activity-desc").split("-");
  const sort = { column, descending: direction === "desc" };
  const { data, error, refetch, isPending } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id }, query: { archived } },
  });
  const { data: gone, isLoading: isLooking } = api.useQuery(
    "get",
    "/orgs/{org_id}/projects",
    { params: { path: { org_id: org.id }, query: { archived: true } } },
    { enabled: !archived && data?.length === 0 },
  );
  useShortcuts([
    {
      keys: "/",
      label: "Search projects",
      group: "List",
      run: () => document.getElementById("search")?.focus(),
    },
    ...(canCreate
      ? [{ keys: "n", label: "New project", group: "List", run: () => go("/projects/new") }]
      : []),
  ]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = sorted(
    (data ?? []).filter((p) => {
      const text = `${p.name} ${p.description ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w)) && (!kinds.length || kinds.includes(p.modality));
    }),
    sort,
  );
  const present = [...new Set(data?.map((p) => p.modality))];
  const seesPeople = !!data?.some((p) => p.people_count);
  const filtered = !!q || kinds.length > 0;

  const nothing = filtered ? (
    <Empty
      icon={SearchX}
      title={q ? `No project matches “${q}”` : "No project of this kind"}
      action={<Button onClick={() => set({ q: null, kind: null })}>Show all projects</Button>}
    />
  ) : archived ? (
    <Empty icon={Archive} title="Nothing is archived">
      Archive a project in its settings when its work is over. It keeps its labels and can come
      back.
    </Empty>
  ) : isLooking ? null : gone?.length ? (
    canCreate || seesAll ? (
      <Empty
        icon={Archive}
        title="No project is in use"
        action={
          <>
            {canCreate && (
              <ButtonLink to="/projects/new" variant="primary" icon={Plus}>
                New project
              </ButtonLink>
            )}
            <Button onClick={() => set({ archived: "1" })}>Show what is archived</Button>
          </>
        }
      >
        {plural(gone.length, "project is", "projects are")} archived.
      </Empty>
    ) : (
      <Empty icon={Archive} title="Your projects are finished">
        New tasks appear here when somebody adds you to another one.
      </Empty>
    )
  ) : (
    <Empty
      icon={FolderKanban}
      title="No projects yet"
      action={
        canCreate && (
          <>
            <ButtonLink to="/projects/new" variant="primary" icon={Plus}>
              New project
            </ButtonLink>
            {canImport && (
              <ButtonLink to="/projects/import" icon={Import}>
                Bring a project from another tool
              </ButtonLink>
            )}
          </>
        )
      }
    >
      {canCreate
        ? "A project says which data is labeled, what people say about it and who does the work."
        : "You see projects here when somebody adds you to one."}
    </Empty>
  );

  return (
    <Page
      title="Projects"
      actions={
        canCreate && (
          <>
            {canImport && (
              <ButtonLink to="/projects/import" icon={Import} className="max-sm:hidden">
                Import
              </ButtonLink>
            )}
            <ButtonLink to="/projects/new" variant="primary" icon={Plus}>
              New project
            </ButtonLink>
          </>
        )
      }
    >
      <DropToBegin>
        <div className="mb-6 flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <FilterBar
              filters={[
                {
                  id: "kind",
                  name: "Kind",
                  value: kinds.length ? kinds.map((k) => MODALITIES[k].name).join(", ") : null,
                  onClear: () => set({ kind: null }),
                  choices: {
                    options: present.map((k) => ({ value: k, text: MODALITIES[k].name })),
                    chosen: kinds,
                    many: true,
                    onPick: (kind) => set({ kind: toggled(kinds, kind) }),
                  },
                },
                {
                  id: "archived",
                  name: "In use or archived",
                  value: archived ? "Archived" : null,
                  onClear: () => set({ archived: null }),
                  choices: {
                    options: [
                      { value: "active", text: "In use" },
                      { value: "archived", text: "Archived" },
                    ],
                    chosen: [archived ? "archived" : "active"],
                    onPick: (v) => set({ archived: v === "archived" ? "1" : null }),
                  },
                },
              ]}
            >
              <SearchInput
                id="search"
                value={q}
                onChange={(q) => set({ q })}
                placeholder="Search projects"
              />
            </FilterBar>
          </div>
          <div className="max-sm:hidden">
            <Segmented
              aria-label="How they are shown"
              value={asList ? "list" : "tiles"}
              onChange={(v) => set({ view: v === "list" ? "list" : null })}
              options={[
                { value: "tiles", label: <LayoutGrid aria-label="Tiles" />, title: "Tiles" },
                { value: "list", label: <List aria-label="List" />, title: "List" },
              ]}
            />
          </div>
        </div>
        <Samples samples={data?.filter((p) => p.is_sample) ?? []} />
        {error && !data ? (
          <LoadError error={error} retry={refetch} />
        ) : asList ? (
          <DataTable
            key={String(archived)}
            label="Projects"
            rowHeight={68}
            rows={found}
            rowKey={(p) => p.id}
            to={(p) => `/projects/${p.id}`}
            columns={COLUMNS.filter((c) => c.id !== "people" || seesPeople || isPending)}
            sort={sort}
            onSort={(s) => set({ sort: `${s.column}-${s.descending ? "desc" : "asc"}` })}
            loading={isPending}
            empty={nothing}
          />
        ) : isPending ? (
          <Waiting>
            <TileSkeletons count={8} />
          </Waiting>
        ) : found.length ? (
          <ul className={TILES}>
            {found.map((p) => (
              <ProjectTile key={p.id} project={p} />
            ))}
          </ul>
        ) : (
          nothing
        )}
      </DropToBegin>
    </Page>
  );
}

/** One way out of all the samples, as one click brought them. */
function Samples({ samples }: { samples: Project[] }) {
  const canDelete = useCan("project.manage");
  const remove = useDeleteProjects();
  if (!canDelete || !samples.length) return null;
  const ask = async () => {
    if (await confirm(aboutSamples(samples)))
      remove.mutate(
        { projects: samples },
        { onSuccess: () => toast(`Deleted ${plural(samples.length, "sample project")}`) },
      );
  };
  return (
    <p className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1 text-ink-2 text-small">
      {plural(samples.length, "project here is a sample", "projects here are samples")} to try
      things with.
      <Button size="sm" loading={remove.isPending} onClick={() => void ask()}>
        {samples.length === 1 ? "Delete it" : `Delete all ${count(samples.length)}`}
      </Button>
    </p>
  );
}
