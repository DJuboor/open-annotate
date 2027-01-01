/**
 * Reading a map: where its points are, what they are colored by, what a search found, and the
 * items at them.
 *
 * A map shows all items of a dataset, or those that a project has a task for. Both answer the same
 * questions, each under its own address, so everything here takes a Scope.
 */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { api, http, queries, refresh, type Schemas } from "@/api/client";
import { type Bits, fromBase64 } from "@/map/bits";
import type { MapPoints } from "@/map/find";
import type { LookOf } from "@/map/pictures";
import type { Modality } from "@/ui";
import { tasksChanged } from "../projects/tasks/data";

export type MapStatus = Schemas["MapStatus"];
export type DatasetMapStatus = Schemas["DatasetMapStatus"];
export type Made = Schemas["MapOut"];
export type MapItem = Schemas["MapItem"];
export type LayerChoice = Schemas["LayerChoice"];
export type LayerValue = Schemas["LayerValue"];
export type ItemFilter = Schemas["ItemFilter"];
export type TaskFilter = Schemas["TaskFilter"];
/** How items are compared. There is a map for each. */
export type Way = Schemas["Way"];

export interface Scope {
  kind: "dataset" | "project";
  id: string;
  /** What most of its items are. */
  modality: Modality | undefined;
}

const FOREVER = Number.POSITIVE_INFINITY;

// --- Maps -----------------------------------------------------------------------------------

/** Without a way, the map that says most about the items. */
const wayIn = (way: Way | null) => (way ? { query: { way } } : {});
const projectMaps = (id: string, way: Way | null) =>
  api.queryOptions("get", "/projects/{project_id}/maps", {
    params: { path: { project_id: id }, ...wayIn(way) },
  });
const datasetMap = (id: string, way: Way | null) =>
  api.queryOptions("get", "/datasets/{dataset_id}/map", {
    params: { path: { dataset_id: id }, ...wayIn(way) },
  });

/** The maps of the datasets that a project has items of. One that is being made is asked for again. */
export const useProjectMaps = (projectId: string, way: Way | null = null) =>
  useQuery({
    ...projectMaps(projectId, way),
    refetchInterval: (q) => (q.state.data?.some((m) => m.job) ? 2000 : 60_000),
    // The other map of this project stays until this one is there.
    placeholderData: (before, query) =>
      query?.queryKey[2]?.params.path.project_id === projectId ? before : undefined,
  });

export const useDatasetMap = (datasetId: string, way: Way | null, enabled = true) =>
  useQuery({
    ...datasetMap(datasetId, way),
    enabled,
    refetchInterval: (q) => (q.state.data?.job ? 2000 : 60_000),
    placeholderData: (before) => (before?.dataset_id === datasetId ? before : undefined),
  });

/** What is known about the map of a dataset in another way, asked for before somebody opens it. */
export async function readStatus(
  { kind, id }: Scope,
  datasetId: string,
  way: Way,
): Promise<MapStatus | DatasetMapStatus | undefined> {
  if (kind === "dataset") return queries.fetchQuery(datasetMap(id, way));
  const all = await queries.fetchQuery(projectMaps(id, way));
  return all.find((status) => status.dataset_id === datasetId);
}

export interface Points extends MapPoints {
  id: string;
  /** For each point its position in the regions of the map, or 65535. */
  regionOf: Uint16Array<ArrayBuffer>;
  /** 255 is most unlike all others. */
  oddness: Bits;
}

/** The points of a map never change, so they are read once. */
export const pointsOf = (made: Made | null | undefined) =>
  queryOptions({
    queryKey: ["get", "/dataset-maps/{dataset_map_id}/points", made?.id],
    enabled: !!made,
    staleTime: FOREVER,
    structuralSharing: false,
    queryFn: async ({ signal }): Promise<Points> => {
      const { data } = await http.GET("/dataset-maps/{dataset_map_id}/points", {
        params: { path: { dataset_map_id: made!.id } },
        signal,
      });
      return {
        id: made!.id,
        count: data!.count,
        aspect: made!.aspect,
        places: new Uint16Array(fromBase64(data!.places).buffer),
        regionOf: new Uint16Array(fromBase64(data!.region_of).buffer),
        oddness: fromBase64(data!.oddness),
      };
    },
  });

export const usePoints = (made: Made | null | undefined) => useQuery(pointsOf(made));

// --- What points are colored by -------------------------------------------------------------

/** What the points of a map can be colored by. */
export function layersOf({ kind, id }: Scope, mapId: string | undefined) {
  const path =
    kind === "project" ? "/projects/{project_id}/map/layers" : "/datasets/{dataset_id}/map/layers";
  return queryOptions({
    queryKey: ["get", path, id, mapId],
    enabled: !!mapId,
    staleTime: 30_000,
    queryFn: async ({ signal }): Promise<LayerChoice[]> => {
      const query = { map_id: mapId! };
      const { data } =
        kind === "project"
          ? await http.GET("/projects/{project_id}/map/layers", {
              params: { path: { project_id: id }, query },
              signal,
            })
          : await http.GET("/datasets/{dataset_id}/map/layers", {
              params: { path: { dataset_id: id }, query },
              signal,
            });
      return data!;
    },
  });
}

export const useLayers = (scope: Scope, mapId: string | undefined) =>
  useQuery(layersOf(scope, mapId));

/** What every point is like in one respect: one of some names, or an amount. */
export interface Layer {
  by: string;
  name: string;
  /** For each point its position in values, or an amount from 0 to 254. 255 says nothing. */
  codes: Bits;
  values: LayerValue[];
  /** For each value the points that have it too, but the code of another. */
  also: (Bits | null)[];
  /** What the points without a value are called, where they are not without one yet. */
  others?: string;
  low: number | null;
  high: number | null;
  /** For each value the number of its color, where that is not its position. */
  colors?: readonly number[];
}

export function layerOf({ kind, id }: Scope, mapId: string | undefined, by: string | undefined) {
  const path =
    kind === "project" ? "/projects/{project_id}/map/layer" : "/datasets/{dataset_id}/map/layer";
  return queryOptions<Layer>({
    queryKey: ["get", path, id, mapId, by],
    enabled: !!mapId && !!by,
    staleTime: 30_000,
    structuralSharing: false,
    // Another color on the same map comes in place of the old one. Another map has other points.
    placeholderData: (before, query) => (query?.queryKey[3] === mapId ? before : undefined),
    queryFn: async ({ signal }): Promise<Layer> => {
      const query = { map_id: mapId!, by: by! };
      const { data } =
        kind === "project"
          ? await http.GET("/projects/{project_id}/map/layer", {
              params: { path: { project_id: id }, query },
              signal,
            })
          : await http.GET("/datasets/{dataset_id}/map/layer", {
              params: { path: { dataset_id: id }, query },
              signal,
            });
      const { codes, low = null, high = null, ...layer } = data!;
      const also = layer.values.map((value) => (value.also ? fromBase64(value.also) : null));
      return { ...layer, low, high, also, codes: fromBase64(codes) };
    },
  });
}

export const useLayer = (
  scope: Scope,
  mapId: string | undefined,
  by: string | undefined,
  refetchInterval: number | false = false,
) => useQuery({ ...layerOf(scope, mapId, by), refetchInterval });

// --- Finding --------------------------------------------------------------------------------

export interface Wanted {
  filter: ItemFilter | TaskFilter | null;
  /** What to look for, in words, or the id of the item that others should be like. */
  q?: string | null;
  like?: string | null;
}

export interface Found {
  count: number;
  /** The points that match the filter. */
  bits: Bits | null;
  /** How well each fits what was looked for, 255 best. */
  closeness: Bits | null;
  /** Those that fit best, best first. */
  best: number[];
  /** How many of them are called what was looked for. They fit best. */
  named: number;
}

export function foundOf({ kind, id }: Scope, mapId: string | undefined, wanted: Wanted | null) {
  const path =
    kind === "project" ? "/projects/{project_id}/map/find" : "/datasets/{dataset_id}/map/find";
  return queryOptions<Found>({
    queryKey: ["post", path, id, mapId, wanted],
    enabled: !!mapId && !!wanted,
    staleTime: 30_000,
    structuralSharing: false,
    refetchOnWindowFocus: false, // what somebody goes through stays as it is
    placeholderData: (before, query) => (query?.queryKey[3] === mapId ? before : undefined),
    queryFn: async ({ signal }): Promise<Found> => {
      const { filter, q, like } = wanted!;
      const { data } =
        kind === "project"
          ? await http.POST("/projects/{project_id}/map/find", {
              params: { path: { project_id: id } },
              body: { map_id: mapId!, filter: filter as TaskFilter, q, like },
              signal,
            })
          : await http.POST("/datasets/{dataset_id}/map/find", {
              params: { path: { dataset_id: id } },
              body: { map_id: mapId!, filter: filter as ItemFilter, q, like },
              signal,
            });
      const { count, bits, closeness, best, named } = data!;
      return {
        count,
        bits: bits ? fromBase64(bits) : null,
        closeness: closeness ? fromBase64(closeness) : null,
        best,
        named,
      };
    },
  });
}

export const useFound = (scope: Scope, mapId: string | undefined, wanted: Wanted | null) =>
  useQuery(foundOf(scope, mapId, wanted));

// --- Items ----------------------------------------------------------------------------------

const MOST = 200; // that the API gives at once
const AT_ONCE = 4; // requests

/**
 * The items at points. Lists, cards and the map ask for the ones they show; they are read together
 * and kept as long as the map is open.
 */
export class ItemsAt {
  private readonly known = new Map<number, MapItem | null>();
  private readonly wanted = new Set<number>();
  private readonly listeners = new Set<() => void>();
  private running = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Goes up when more is known. */
  version = 0;

  constructor(private readonly read: (points: number[]) => Promise<MapItem[]>) {}

  /** The items that are known. */
  get all(): MapItem[] {
    return [...this.known.values()].filter((item) => item !== null);
  }

  /** The item, null when there is none to see, or undefined while it is not known. */
  readonly at = (n: number): MapItem | null | undefined => this.known.get(n);

  readonly need = (points: Iterable<number>): void => {
    for (const n of points) if (!this.known.has(n)) this.wanted.add(n);
    this.timer ??= setTimeout(this.go, 12);
  };

  /** Adds what another request has said already. */
  readonly learn = (items: Iterable<MapItem>): void => {
    for (const item of items) if (item.n !== null) this.known.set(item.n, item);
    this.changed();
  };

  /** Reads these again, or everything, as somebody changed them. The old ones show until then. */
  readonly renew = (points: Iterable<number> = [...this.known.keys()]): void => {
    for (const n of points) this.wanted.add(n);
    this.timer ??= setTimeout(this.go, 12);
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private readonly go = (): void => {
    this.timer = undefined;
    while (this.running < AT_ONCE && this.wanted.size) {
      // What was asked for last is what somebody looks at now.
      const points = [...this.wanted].slice(-MOST);
      for (const n of points) this.wanted.delete(n);
      this.running += 1;
      void this.read(points)
        .then((items) => {
          const found = new Map(items.map((item) => [item.n, item]));
          for (const n of points) this.known.set(n, found.get(n) ?? null);
          this.changed();
        })
        .catch(() => {}) // asked for again when it is shown the next time
        .finally(() => {
          this.running -= 1;
          this.go();
        });
    }
  };

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

/** @param known What another map has said already about items that are on this one too. */
export function useItemsAt(
  { kind, id }: Scope,
  mapId: string | undefined,
  known: readonly MapItem[] = NONE,
): ItemsAt {
  return useMemo(() => {
    const items = new ItemsAt(async (points) => {
      if (!mapId) return [];
      const body = { map_id: mapId, points };
      const { data } =
        kind === "project"
          ? await http.POST("/projects/{project_id}/map/items", {
              params: { path: { project_id: id } },
              body,
            })
          : await http.POST("/datasets/{dataset_id}/map/items", {
              params: { path: { dataset_id: id } },
              body,
            });
      return data!;
    });
    items.learn(known);
    return items;
  }, [kind, id, mapId, known]);
}
const NONE: readonly MapItem[] = [];

/** Draws again whenever more items are known. */
export const useKnown = (items: ItemsAt): number =>
  useSyncExternalStore(items.subscribe, () => items.version);

/** What the points of a map look like from close by, as far as it is known. */
export function useLooks(items: ItemsAt): LookOf {
  const version = useKnown(items);
  // Another function tells the map that more is known.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  return useCallback(
    (n) => {
      const item = items.at(n);
      if (!item) return item;
      return item.thumb_url ?? (item.preview ? { words: item.preview } : null);
    },
    [items, version],
  );
}

/** Texts and chats have no picture. Their first words say what they are. */
export const hasWords = ({ modality }: Scope): boolean =>
  modality === "text" || modality === "chat";

// --- Changes --------------------------------------------------------------------------------

/** Reads again what a map shows, after tasks or items changed. */
export const mapChanged = () =>
  Promise.all([
    tasksChanged(),
    refresh(
      "/projects/{project_id}/maps",
      "/projects/{project_id}/map/layers",
      "/projects/{project_id}/map/layer",
      "/projects/{project_id}/map/find",
      "/projects/{project_id}/doubts",
      "/projects/{project_id}/doubts/tasks",
      "/datasets/{dataset_id}/map",
      "/datasets/{dataset_id}/map/layers",
      "/datasets/{dataset_id}/map/layer",
      "/datasets/{dataset_id}/map/find",
    ),
  ]);
