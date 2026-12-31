/**
 * All items of a dataset: on a map on which similar ones lie together, as photos, or as a list.
 * Whatever is chosen in one of them can be tagged, sent to a project, or deleted.
 */
import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAddress } from "@/lib/address";
import { DOCKED, useMedia } from "@/lib/media";
import { type Bits, countBits } from "@/map/bits";
import { useCan } from "@/shell/me";
import {
  Empty,
  FileDrop,
  FilterChips,
  Heading,
  IconButton,
  Notice,
  Page,
  Spinner,
  toast,
  useTitle,
} from "@/ui";
import { Chosen } from "../explore/Chosen";
import { type DatasetMapStatus, type Scope, useDatasetMap } from "../explore/data";
import { MapStage, Matching } from "../explore/MapStage";
import { matching, PhotosView } from "../explore/PhotosView";
import { inArea, useMapState } from "../explore/state";
import { firstView, type View, ViewSwitch } from "../explore/ViewSwitch";
import { Actions } from "./Actions";
import { AddData } from "./add/AddData";
import { useDropped } from "./add/FromFiles";
import { readLeft, useArrivals } from "./add/intake";
import { OtherTables } from "./add/OtherTables";
import { Browser } from "./Browser";
import { useThisDataset } from "./Dataset";
import { Details, type Steps } from "./Details";
import { useFacets } from "./data";
import { useFilters } from "./Filters";
import { readFilter } from "./filter";
import { MapNote } from "./MapNote";
import { Regions } from "./Regions";
import { type Dataset, hasText, kindsIn, mainKind, nounOf } from "./words";

export default function Explore() {
  const dataset = useThisDataset();
  const canWrite = useCan("data.write");
  const { set } = useAddress();
  useTitle(dataset.name);
  const hasItems = dataset.item_count > 0;
  const { data: status, isPending } = useDatasetMap(dataset.id, hasItems);
  if (!hasItems) {
    return canWrite ? (
      <Page title="Add data">
        <AddData dataset={dataset} way="files" onWay={(add) => set({ add }, { push: true })} />
      </Page>
    ) : (
      <Empty title="Nothing here yet">Somebody who manages data has to add files or texts.</Empty>
    );
  }
  if (isPending) {
    return (
      <div className="grid h-full place-items-center text-ink-3">
        <Spinner className="size-6" />
      </div>
    );
  }
  return <Items key={dataset.id} dataset={dataset} status={status} />;
}

/** What did not come along when files were dropped, until somebody has read it. */
function LeftOut({ datasetId }: { datasetId: string }) {
  const { set } = useAddress();
  const drop = useDropped((s) => s.drop);
  const arrival = useArrivals((s) => s.arrivals.find((a) => a.datasetId === datasetId));
  const { left = [], tables = [], about = [] } = arrival ?? {};
  if (!left.length && !tables.length && !about.length) return null;
  return (
    <Notice
      tone={left.length + tables.length ? "warn" : "info"}
      className="mb-3 max-w-xl items-center"
      action={<IconButton icon={X} label="Dismiss" size="sm" onClick={() => readLeft(datasetId)} />}
    >
      {left.length > 0 && <p>{left.join(". ")}.</p>}
      <OtherTables
        tables={tables}
        about={about}
        onOpen={(table) => {
          drop(datasetId, [table], "rows");
          set({ add: "table" }, { push: true });
        }}
      />
    </Notice>
  );
}

function Items({ dataset, status }: { dataset: Dataset; status: DatasetMapStatus | undefined }) {
  const canWrite = useCan("data.write");
  const isDocked = useMedia(DOCKED);
  const address = useAddress();
  const { one, set, openPanel } = address;
  const facets = useFacets(dataset.id).data;
  const q = one("q");
  const filters = [
    ...(q ? [{ id: "q", name: "Search", value: q, onClear: () => set({ q: null }) }] : []),
    ...useFilters(dataset, facets),
  ];
  const filter = useMemo(() => readFilter(address), [address]);
  const isFiltered = Object.keys(filter).length > 0;
  const drop = useDropped((s) => s.drop);

  // The first map comes about a minute after the data. It does not push the photos away that
  // somebody is looking at.
  const isReady = !!status?.map;
  const [usesMap, setUsesMap] = useState(isReady);
  const showMap = () => {
    setUsesMap(true);
    set({ view: "map" });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: said once, when it is ready
  useEffect(() => {
    if (isReady && !usesMap) {
      toast("Similar items lie together on a map now", { label: "Show the map", run: showMap });
    }
  }, [isReady]);

  const { id } = dataset;
  const modality = mainKind(dataset);
  const scope = useMemo<Scope>(() => ({ kind: "dataset", id, modality }), [id, modality]);
  const map = useMapState(scope, usesMap ? status : undefined, filter, isFiltered);
  const [first] = useState(() => firstView(dataset.item_count, isFiltered));
  const asked = (one("view") as View | null) ?? first;
  const view = asked === "map" && !usesMap ? "photos" : asked;
  const switcher = (
    <ViewSwitch
      view={view}
      kind={mainKind(dataset)}
      views={isReady ? undefined : ["photos", "list"]}
      onChange={(to) =>
        to === "map"
          ? showMap()
          : set({ view: to, only: map?.area && view === "map" ? "1" : null }, { push: true })
      }
    />
  );

  const open = one("item");
  const say = (n: number) => nounOf(dataset, n);
  const similar = (id: string) =>
    set({ like: id, find: null, item: null, view: view === "list" ? "photos" : view });
  const actions = (area: Bits, onDone: () => void, onChanged?: () => void, grouped?: string[]) =>
    canWrite && (
      <Actions
        dataset={dataset}
        choice={{
          selection: { filter: inArea(map!, area) },
          size: countBits(area),
          clear: onDone,
        }}
        onChanged={onChanged}
        grouped={grouped}
      />
    );
  const details = (steps?: Steps) => (
    <Details
      itemId={open}
      onClose={() => address.closePanel({ item: null })}
      steps={steps}
      canWrite={canWrite}
      onSimilar={similar}
      tags={facets?.tags}
    />
  );
  const note = (
    <>
      <LeftOut datasetId={id} />
      {status && <MapNote status={status} />}
    </>
  );
  return (
    <FileDrop
      page
      disabled={!canWrite}
      hint={`Drop to add to ${dataset.name}`}
      className={view === "map" ? "h-full" : "min-h-full"}
      onFiles={(files) => {
        drop(dataset.id, files);
        set({ add: "files" }, { push: true });
      }}
    >
      <Heading className="sr-only">{dataset.name}</Heading>
      {view === "list" || !usesMap ? (
        <Browser
          dataset={dataset}
          layout={view === "list" ? "list" : "photos"}
          switcher={switcher}
          note={note}
          onSimilar={usesMap ? similar : undefined}
        />
      ) : !map ? (
        <div className="grid h-full place-items-center text-ink-3">
          <Spinner className="size-6" />
        </div>
      ) : view === "photos" ? (
        <PhotosView
          key={map.made.id}
          map={map}
          kind={mainKind(dataset)}
          hasText={hasText(dataset)}
          say={say}
          filters={filters}
          buttons={switcher}
          note={note}
          open={open}
          onOpen={(item) => openPanel({ item: item.id })}
          actions={
            canWrite ? (area, done, grouped) => actions(area, done, done, grouped) : undefined
          }
          details={details}
        />
      ) : (
        <MapStage
          map={map}
          hasText={hasText(dataset)}
          label="What is in it"
          listed="region"
          filters={filters}
          switcher={switcher}
          onDetails={(item) => openPanel({ item: item.id })}
          home={
            <>
              {isFiltered && (
                <Matching words={matching(say(map.total), map.total)}>
                  <FilterChips filters={filters} />
                </Matching>
              )}
              <Regions
                map={map}
                title={isFiltered ? say(map.total) : kindsIn(dataset.modalities)}
                say={say}
                beside={isDocked && switcher}
                note={note}
              />
            </>
          }
          area={
            <Chosen
              map={map}
              say={say}
              onPhotos={() => set({ view: "photos", only: "1" }, { push: true })}
            >
              {map.area && actions(map.area, () => map.setArea(null))}
            </Chosen>
          }
        >
          {details()}
        </MapStage>
      )}
    </FileDrop>
  );
}
