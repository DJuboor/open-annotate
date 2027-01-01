/**
 * All the data of a project in one place: as a map on which similar items lie together, as photos,
 * or as a list. The three show the same tasks with the same filters, so people can go from a pool
 * of different answers to the photos in it, and from there to a single task.
 */
import { Plus } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Navigate, useSearchParams } from "react-router";
import type { Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import type { MapMark } from "@/map/stage";
import { ISLAND } from "@/shell/bar";
import { isRunning, type Job, JobProgress, useJob } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  type Filter,
  FilterChips,
  Heading,
  IconButton,
  SearchInput,
  SelectionBar,
  Spinner,
  toast,
  useTitle,
} from "@/ui";
import { Regions } from "../datasets/Regions";
import { useWords } from "../datasets/useWords";
import { searchIn } from "../datasets/words";
import { AddData } from "../projects/overview/AddData";
import { Actions } from "../projects/tasks/Actions";
import { Cut, cutInWords } from "../projects/tasks/Cut";
import { Detail } from "../projects/tasks/Detail";
import { type TasksChosen, tasksChanged, useTaskCounts, useTasks } from "../projects/tasks/data";
import { useTaskFilters } from "../projects/tasks/filters";
import { said } from "../projects/tasks/words";
import { items as inItems } from "../projects/workflow";
import { Chosen } from "./Chosen";
import { type MapStatus, mapChanged, type Scope, useProjectMaps } from "./data";
import { useDoubts, useDoubtTasks, useElsewhere, usePointsOf } from "./doubts";
import { Frame } from "./Frame";
import { LabelArea } from "./LabelArea";
import { By } from "./Legend";
import { MapStage, Matching } from "./MapStage";
import { Needs } from "./Needs";
import { NeedsLine } from "./NeedsLine";
import { AnswerButton, questionsForAreas } from "./OneAnswer";
import { matching, PhotosView, usePhotoSize } from "./PhotosView";
import { Settle } from "./Settle";
import { inArea, type MapState, useMapState } from "./state";
import { TaskCards, useTaskCards } from "./TaskCards";
import { TaskTable } from "./TaskTable";
import { firstView, type View, ViewSwitch } from "./ViewSwitch";
import { isPart, onlyOn, readWay } from "./ways";

export default function Explore() {
  const project = useProject();
  useTitle("Explore");
  // People who only label see their own work, and that is in the queue.
  if (!useCanInProject("project.read")) return <Navigate to={`/projects/${project.id}`} replace />;
  return <Tasks />;
}

function Tasks() {
  const project = useProject();
  const { one } = useAddress();
  const maps = useProjectMaps(project.id, readWay(one("alike")));
  const filters = useTaskFilters();
  if (maps.isPending) return <Loading />;
  const datasets = maps.data ?? [];
  const made = datasets.filter((m) => m.map);
  const status = made.find((m) => m.dataset_id === one("map")) ?? made[0];
  return (
    <Page
      key={project.id}
      status={status}
      others={datasets.length > 1 ? made : []}
      pending={datasets.find((m) => !m.map && (m.job || m.reason))}
      filters={filters}
    />
  );
}

const Loading = () => (
  <div className="grid h-full place-items-center text-ink-3">
    <Spinner className="size-6" />
  </div>
);

type Filters = ReturnType<typeof useTaskFilters>;

function Page({
  status,
  others,
  pending,
  filters,
}: {
  status: MapStatus | undefined;
  /** The maps of the datasets, when the project has items of several. */
  others: MapStatus[];
  /** A dataset without a map, with what is being done about it. */
  pending: MapStatus | undefined;
  filters: Filters;
}) {
  const project = useProject();
  const manages = useCanInProject("project.manage");
  const canAdd = useCan("data.read") && manages && !project.archived_at;
  const { one, set, openPanel, closePanel } = useAddress();
  const { filter, isFiltered, people, batches } = filters;
  const [first] = useState(() =>
    firstView(status?.items ?? 0, isFiltered, !!one("doubt") && !one("settle")),
  );
  const asked = (one("view") as View | null) ?? first;
  const view = asked === "map" && !status ? "photos" : asked;
  const { id, modality } = project;
  // There is a map for each dataset. Photos are those of all, until somebody chooses one dataset
  // or something that only its map knows, such as what is similar.
  const isSeveral = others.length > 0;
  const ofOne = !isSeveral || ["map", "only", "like", "find"].some((name) => one(name));
  const every = useTaskCounts(id, { filter }, isSeveral).data;
  const say = (n: number) => {
    const total = every && (filter.is_gold ? every.gold : every.total);
    const all = inItems(total ?? n, modality);
    return total === undefined || total === n ? all : `${count(n)} of ${all}`;
  };
  const scope = useMemo<Scope>(() => ({ kind: "project", id, modality }), [id, modality]);
  const map = useMapState(scope, status, filter, isFiltered);
  const sayHere = (n: number) =>
    map && isPart(map) ? `${count(n)} of ${inItems(map.status.items, modality)}` : say(n);

  // What changes many tasks at once may take a while.
  type Doing = { job: Job; action: Parameters<typeof said>[0] | "cut" };
  const [job, setJob] = useState<Doing | null>(null);
  const running = useJob(job?.job.id, (ended) => {
    const { changed = 0, left = {} } = (ended.result ?? {}) as Partial<Schemas["TasksEdited"]>;
    if (ended.state === "succeeded" && job)
      toast(job.action === "cut" ? cutInWords(ended.result) : said(job.action, changed ?? 0, left));
    if (ended.state !== "failed") setJob(null);
    void mapChanged();
  });
  const holder = people.find((p) => p.user.id === filter.user_id)?.user;
  const reviews = useCanInProject("task.review");
  const canAnswer =
    reviews &&
    !project.archived_at &&
    !project.workflow.talk &&
    questionsForAreas(project.label_schema).length > 0;
  const answer = (chosen: TasksChosen, onDone: () => void) =>
    canAnswer && <AnswerButton chosen={chosen} onDone={onDone} renew={map?.items.renew} />;
  const actions = (chosen: TasksChosen, onDone: () => void) =>
    manages && (
      <Actions
        chosen={chosen}
        holder={holder}
        batches={batches}
        onJob={(job, action) => setJob({ job, action })}
        onDone={() => {
          onDone();
          void mapChanged();
          map?.items.renew();
        }}
      />
    );

  const open = one("task");
  const show = useCallback((task: string) => openPanel({ task }), [openPanel]);
  const batchName = (id: string | null) =>
    batches.length > 1 ? batches.find((b) => b.id === id)?.name : undefined;
  /** Which dataset the map is of, for the address. */
  const here = isSeveral && status ? status.dataset_id : null;
  const switcher = (
    <ViewSwitch
      view={view}
      kind={project.modality}
      views={status ? undefined : ["photos", "list"]}
      onChange={(to) =>
        to === "photos" && !(map?.area && view === "map")
          ? set({ view: to, only: null, map: null }, { push: true })
          : set({ view: to, only: to === "photos" ? "1" : null, map: here }, { push: true })
      }
    />
  );
  const parts: Parts = {
    ...filters,
    open,
    show,
    actions,
    answer,
    canAnswer,
    canChoose: manages || canAnswer,
    batchName,
    canAdd,
    switcher,
    buttons: (
      <>
        {canAdd && <AddButton />}
        {switcher}
      </>
    ),
    details: (onMove) =>
      open && (
        <Detail
          taskId={open}
          onClose={() => closePanel({ task: null })}
          onMove={onMove}
          onSimilar={
            map
              ? ({ item_id, dataset_id }) => {
                  const of = others.some((m) => m.dataset_id === dataset_id) ? dataset_id : null;
                  const like = { like: item_id, find: null, map: of };
                  set({ ...like, task: null, view: "photos" }, { push: true });
                }
              : undefined
          }
          batchName={batchName}
        />
      ),
    say,
    datasets: isSeveral && (
      <Datasets
        maps={others}
        current={view === "map" || ofOne ? status : undefined}
        isMap={view === "map"}
        onChange={(map) =>
          set({ map, alike: null, chosen: null, only: null, like: null, find: null })
        }
      />
    ),
    here,
  };
  return (
    <>
      <Heading className="sr-only">Explore</Heading>
      {view === "list" || !status || (view === "photos" && !ofOne) ? (
        <ListView parts={parts} pending={pending} isCards={view !== "list"} />
      ) : !map ? (
        <Loading />
      ) : view === "photos" ? (
        <PhotosView
          key={status.dataset_id}
          map={map}
          kind={project.modality}
          hasText={parts.hasText}
          note={<NeedsLine items={map.items} isFiltered={isFiltered} />}
          say={sayHere}
          source={parts.datasets}
          filters={withName(parts)}
          buttons={parts.buttons}
          open={open}
          onOpen={(item) => item.task && show(item.task.id)}
          actions={
            parts.canChoose
              ? (area, done) => (
                  <>
                    {answer({ filter: inArea(map, area) }, done)}
                    {actions({ filter: inArea(map, area) }, done)}
                  </>
                )
              : undefined
          }
          details={({ go }) => parts.details(go)}
        />
      ) : (
        <MapView map={map} parts={parts} />
      )}
      {job && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-30 flex justify-center px-4 max-md:bottom-24">
          <div
            className={cn(
              ISLAND,
              "pointer-events-auto flex w-96 max-w-full items-center gap-3 px-4 py-3",
            )}
          >
            <JobProgress job={running ?? job.job} className="flex-1" />
            {!isRunning(running ?? job.job) && (
              <Button size="xs" onClick={() => setJob(null)}>
                Close
              </Button>
            )}
          </div>
        </div>
      )}
      {one("settle") && <Settling />}
      {canAdd && one("cut") && (
        <Cut
          chosen={{ task_ids: one("cut")!.split(",") }}
          onClose={() => closePanel({ cut: null })}
          onJob={(job) => {
            setJob({ job, action: "cut" });
            closePanel({ cut: null });
          }}
        />
      )}
      {canAdd && one("add") && (
        <AddData from={one("add")!} onClose={() => closePanel({ add: null })} />
      )}
    </>
  );
}

/** The group that somebody is deciding, over the map, the photos or the list. */
function Settling() {
  const project = useProject();
  const { one, set, closePanel } = useAddress();
  const doubts = useDoubts(project.id).data?.doubts ?? [];
  const at = doubts.findIndex((d) => d.id === one("doubt"));
  const current = doubts[at];
  if (!current) return null;
  const next = [...doubts.slice(at + 1), ...doubts.slice(0, at)].find((d) => d.open);
  return (
    <Settle
      key={current.id}
      doubt={current}
      number={at + 1}
      next={next}
      onNext={() => next && set({ doubt: next.id })}
      onClose={() => closePanel({ settle: null })}
    />
  );
}

interface Parts extends Filters {
  open: string | null;
  show: (taskId: string) => void;
  actions: (chosen: TasksChosen, onDone: () => void) => ReactNode;
  /** Gives the chosen tasks one answer. */
  answer: (chosen: TasksChosen, onDone: () => void) => ReactNode;
  canAnswer: boolean;
  /** Whether this person can do anything with chosen tasks. */
  canChoose: boolean;
  batchName: (id: string | null) => string | undefined;
  canAdd: boolean;
  switcher: ReactNode;
  /** At the right above photos and lists. */
  buttons: ReactNode;
  /** The task that is open, beside everything else, with the way to the next where there is one. */
  details: (onMove?: (by: number) => void) => ReactNode;
  /** "90 of 130 images" where a map has only those of one dataset. */
  say: (n: number) => string;
  /** Chooses the dataset, when the project has items of several. */
  datasets: ReactNode;
  /** The dataset whose map is shown, for the address, when there are several. */
  here: string | null;
}

/** Which dataset is shown, when a project has items of several. Photos can be those of all. */
function Datasets({
  maps,
  current,
  isMap,
  onChange,
}: {
  maps: MapStatus[];
  current: MapStatus | undefined;
  isMap: boolean;
  onChange: (datasetId: string | null) => void;
}) {
  const group = "Datasets in this project";
  const each = maps.map((m) => ({ by: m.dataset_id, name: m.dataset_name, group }));
  return (
    <By
      small={!isMap}
      label="Data"
      by={current?.dataset_id ?? ""}
      name={current?.dataset_name ?? "All"}
      layers={isMap ? each : [{ by: "", name: "All", group }, ...each]}
      onChange={(by) => onChange(by || null)}
    />
  );
}

/** What was searched for in the list is a filter like the others on the map. */
const withName = ({ filters, q, setQuery }: Filters): Filter[] => [
  ...(q ? [{ id: "q", name: "Search", value: q, onClear: () => setQuery("") }] : []),
  ...filters,
];

// --- As a map -----------------------------------------------------------------------------

function MapView({ map, parts }: { map: MapState; parts: Parts }) {
  const project = useProject();
  const isDocked = useMedia(DOCKED);
  const { one, set } = useAddress();
  const { made, points, items, area, setBright } = map;
  const say = (n: number) => inItems(n, project.modality);

  const doubts = useDoubts(project.id);
  const listed = doubts.data?.doubts;
  const isCalm = !!doubts.data?.computed_at && !listed?.length;
  const wanted = one("doubt");
  const current = listed?.find((d) => d.id === wanted);
  const { data: group } = useDoubtTasks(project.id, current?.id);
  const isHere = current?.map_id === made.id;
  const own = usePointsOf(group?.items, points.count, isHere);
  const bits = useElsewhere(map, isHere ? null : current?.map_id, group?.items) ?? own;
  useEffect(() => {
    if (!bits) return;
    setBright(bits);
    return () => setBright(null);
  }, [bits, setBright]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when its points are known
  useEffect(() => {
    if (bits) map.map.current?.flyTo(bits);
  }, [current?.id, !bits]);
  useEffect(() => {
    // The numbers of their points are those of the map that the group was found on.
    const some = listed?.filter((d) => d.map_id === made.id).flatMap((d) => d.examples) ?? [];
    items.learn(some);
  }, [listed, items, made.id]);

  const marks = useMemo(
    (): MapMark[] =>
      (listed ?? []).flatMap((d, i) =>
        d.map_id === made.id && d.x !== null && d.y !== null
          ? {
              id: d.id,
              number: i + 1,
              label: d.title,
              x: d.x,
              y: d.y,
              state: !d.open ? "done" : d.id === current?.id ? "current" : "open",
            }
          : [],
      ),
    [listed, made.id, current?.id],
  );
  const choose = (doubt: string | null) => {
    map.setOpen(null);
    map.setArea(null);
    set({ doubt, settle: null });
  };

  const [labeling, setLabeling] = useState(false);
  useEffect(() => {
    if (!area) setLabeling(false);
  }, [area]);
  const chips = withName(parts);
  return (
    <MapStage
      map={map}
      hasText={parts.hasText}
      label={isCalm ? "What is in it" : "Needs checking"}
      listed={isCalm ? "region" : undefined}
      filters={chips}
      switcher={parts.switcher}
      source={
        parts.datasets && (
          <>
            {parts.datasets}
            <p className="num px-3.5 pb-2.5 text-ink-3 text-small">{parts.say(map.total)}</p>
          </>
        )
      }
      marks={marks}
      onMark={choose}
      onDetails={(item) => item.task && parts.show(item.task.id)}
      onBack={labeling ? () => setLabeling(false) : undefined}
      onLeave={current && (() => choose(null))}
      home={
        <>
          {map.isFiltered && (
            <Matching words={matching(say(map.total), map.total)}>
              <FilterChips filters={chips} />
            </Matching>
          )}
          <Needs
            found={doubts.data}
            error={doubts.error}
            retry={doubts.refetch}
            current={current}
            beside={isDocked && parts.switcher}
            otherwise={
              <Regions
                map={map}
                title={
                  isPart(map)
                    ? `${count(map.total)} of ${inItems(map.status.items, project.modality)}`
                    : say(map.total)
                }
                say={say}
                beside={isDocked && parts.switcher}
                note={
                  <p className="text-ink-3 text-small">
                    Nothing needs checking. {isPart(map) && onlyOn(map.status.way)}
                  </p>
                }
              />
            }
            onChoose={(doubt) => choose(doubt?.id ?? null)}
            onSettle={(doubt) => set({ doubt: doubt.id, settle: "1" }, { push: true })}
          />
        </>
      }
      area={
        labeling ? (
          <LabelArea map={map} onBack={() => setLabeling(false)} />
        ) : (
          <Chosen
            map={map}
            say={say}
            onLabel={parts.canAnswer ? () => setLabeling(true) : undefined}
            onPhotos={() => set({ view: "photos", only: "1", map: parts.here }, { push: true })}
          >
            {area && parts.actions({ filter: inArea(map, area) }, () => map.setArea(null))}
          </Chosen>
        )
      }
    >
      {parts.details()}
    </MapStage>
  );
}

function AddButton() {
  const { openPanel } = useAddress();
  return (
    <>
      <Button
        size="sm"
        icon={Plus}
        className="max-sm:hidden"
        onClick={() => openPanel({ add: "1" })}
      >
        Add data
      </Button>
      <IconButton
        icon={Plus}
        label="Add data"
        className="sm:hidden"
        onClick={() => openPanel({ add: "1" })}
      />
    </>
  );
}

// --- As a list ----------------------------------------------------------------------------

const NOBODY: ReadonlySet<string> = new Set();

function ListView({
  parts,
  pending,
  isCards,
}: {
  parts: Parts;
  pending: MapStatus | undefined;
  /** As cards, where there is no map that has them. */
  isCards: boolean;
}) {
  const project = useProject();
  const [params] = useSearchParams();
  const { filter, filters, q, setQuery, clear, isFiltered, batches, open, show } = parts;
  const [words, setWords] = useWords(q, setQuery);
  const { one, set } = useAddress();
  const [column = "", direction] = one("sort")?.split("-") ?? [];
  const sort = column ? { column, descending: direction === "desc" } : null;
  const order = !sort ? "newest" : sort.descending ? "most_labels" : "fewest_labels";
  const tasks = useTasks(project.id, filter, order, !isCards);
  const cards = useTaskCards(project.id, filter, isCards);
  const { size, slider, onWidth } = usePhotoSize(project.modality);
  const { data: counts, isPlaceholderData: isCounting } = useTaskCounts(project.id, { filter });
  const list = isCards ? cards : tasks;
  const ids = isCards
    ? (cards.data?.pages.flatMap((p) => p.items.map((item) => item.task!.id)) ?? [])
    : (tasks.data?.pages.flatMap((p) => p.items.map((task) => task.id)) ?? []);
  const total = counts && (filter.is_gold ? counts.gold : counts.total);

  const [selected, setSelected] = useState(NOBODY);
  const [everything, setEverything] = useState(false);
  const deselect = () => {
    setSelected(NOBODY);
    setEverything(false);
  };
  // Another filter shows other tasks. Those that are selected would be out of sight.
  const shown = JSON.stringify(filter);
  // biome-ignore lint/correctness/useExhaustiveDependencies: whenever the filter changes
  useEffect(deselect, [shown]);

  const choice = parts.canChoose && {
    selected: everything ? new Set(ids) : selected,
    onSelect: (next: ReadonlySet<string>) => {
      setEverything(false);
      setSelected(next);
    },
  };

  const all = everything ? { filter } : { task_ids: [...selected] };

  /** This list with a task open beside it, or without when it is open. */
  const linkTo = (id: string) => {
    const next = new URLSearchParams(params);
    if (id === open) next.delete("task");
    else next.set("task", id);
    return `?${next}`;
  };
  const move = (by: number) => {
    const at = ids.indexOf(open ?? "");
    const next = ids[at + by];
    if (next) show(next);
    if (at + by > ids.length - 10 && list.hasNextPage) void list.fetchNextPage();
  };
  return (
    <Frame
      filters={filters}
      buttons={parts.buttons}
      hasDetails={!!open}
      search={
        <SearchInput
          value={words}
          onChange={setWords}
          size="md"
          placeholder={searchIn(parts.hasText)}
          className="max-sm:basis-full sm:w-80"
        />
      }
    >
      {pending && <NoMap status={pending} />}
      <NeedsLine isFiltered={isFiltered} />
      <div className="flex min-h-9 items-center gap-4 pb-2 text-small">
        <p className="num text-ink-2" aria-live="polite">
          {total !== undefined &&
            (isCounting
              ? "Looking"
              : isFiltered
                ? matching(inItems(total, project.modality), total)
                : inItems(total, project.modality))}
        </p>
        <span className="flex-1" />
        {isCards && slider}
        {isCards && parts.datasets}
      </div>
      <div className={cn("transition-opacity", list.isPlaceholderData && "opacity-60")}>
        {isCards ? (
          <TaskCards
            cards={cards}
            total={total}
            size={size}
            onWidth={onWidth}
            open={open}
            onOpen={show}
            {...choice}
            onEverything={() => setEverything(true)}
            onClear={isFiltered ? clear : undefined}
          />
        ) : (
          <TaskTable
            tasks={tasks}
            open={open}
            linkTo={linkTo}
            {...choice}
            batchName={batches.length > 1 && !filter.batch_id ? parts.batchName : undefined}
            isFiltered={isFiltered}
            onClear={clear}
            canAdd={parts.canAdd}
            byFinished={!!(filter.finished_since || filter.finished_until)}
            sort={sort}
            onSort={(s) => set({ sort: `${s.column}-${s.descending ? "desc" : "asc"}` })}
          />
        )}
      </div>
      {parts.canChoose && (
        <SelectionBar
          selected={everything ? (total ?? 0) : selected.size}
          total={total}
          everything={everything}
          onEverything={() => setEverything(true)}
          onClear={deselect}
        >
          {parts.answer(all, deselect)}
          {parts.actions(all, () => {
            deselect();
            void tasksChanged();
          })}
        </SelectionBar>
      )}
      {parts.details(move)}
    </Frame>
  );
}

/** Why there is no map, or how far the first one is. */
function NoMap({ status: { job, reason } }: { status: MapStatus }) {
  if (job && isRunning(job)) {
    return (
      <div className="mb-3 flex max-w-xl items-center gap-4 rounded-md bg-hover px-4 py-3">
        <JobProgress job={job} className="flex-1" />
      </div>
    );
  }
  return reason ? <p className="mb-2 text-ink-3 text-small">{reason}</p> : null;
}
