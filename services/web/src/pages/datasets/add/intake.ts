/** Files dropped where there is no dataset yet: they become one, and are on their way at once. */
import { create } from "zustand";
import { http, refresh, type Schemas } from "@/api/client";
import { date } from "@/lib/format";
import { freeName } from "@/pages/projects/workflow";
import { type FoundFile, type ItemLook, MODALITIES, type Modality } from "@/ui";
import { type Outgoing, startUpload } from "../uploads";
import { onlyPacked } from "./archives";
import {
  bundled,
  check,
  isList,
  leftOut,
  looksOf,
  mostOf,
  nameOfFiles,
  sortOut,
  tablesIn,
  withoutNotes,
} from "./check";
import { withLabels } from "./labels";
import { partTables } from "./tables";

export interface Arrival {
  datasetId: string;
  kinds: Partial<Record<Modality, number>>;
  /** Most files are of this kind. */
  modality: Modality;
  /** The first pictures, from the computer, until the server has its own. */
  looks: ItemLook[];
  /** What was left out and why. */
  left: string[];
  /** Files with labels among those, which a project can take. */
  labels?: FoundFile[];
  /** Tables among them, whose rows can be items of their own. */
  tables?: FoundFile[];
  /** Tables that say something about the other files. */
  about?: FoundFile[];
  /** Whether the files say what kind each item is, which became their tags. */
  hasClasses?: boolean;
}

/** Datasets that were made from dropped files since this tab was opened. */
export const useArrivals = create<{ arrivals: Arrival[] }>()(() => ({ arrivals: [] }));

export const arrive = (arrival: Arrival) =>
  useArrivals.setState(({ arrivals }) => ({ arrivals: [arrival, ...arrivals] }));

/** Forgets what was left out, because somebody has read it. */
export const readLeft = (datasetId: string) =>
  useArrivals.setState(({ arrivals }) => ({
    arrivals: arrivals.map((a) =>
      a.datasetId === datasetId ? { ...a, left: [], tables: [], about: [] } : a,
    ),
  }));

/** Makes a dataset with a name like the one that is wanted. */
export async function makeDataset(orgId: string, wanted: string): Promise<Schemas["DatasetOut"]> {
  const path = { params: { path: { org_id: orgId } } };
  const { data: datasets } = await http.GET("/orgs/{org_id}/datasets", path);
  const taken = datasets!.map((d) => d.name);
  const { data } = await http.POST("/orgs/{org_id}/datasets", {
    ...path,
    body: { name: freeName(wanted.slice(0, 180), taken) },
  });
  await refresh("/orgs/{org_id}/datasets");
  return data!;
}

/** Files that can be read in more than one way, so that people look at them first. */
export interface Tables {
  files: Outgoing[];
  /** Set when each is one recording: whether all of them say when each value was measured. */
  measured?: { hasTime: boolean };
  /** Set when it is a file of text, whose lines can be texts or one text together. */
  isText?: boolean;
}

const LOOKS = 5;

/** Makes a dataset from files, and sends them. */
export async function begin(
  orgId: string,
  files: Outgoing[],
  {
    modality,
    kinds = { [modality]: files.length },
    looks = looksOf(files, LOOKS),
    left = [],
    labels,
    tables,
    about,
  }: Omit<Partial<Arrival>, "modality"> & Pick<Arrival, "modality">,
): Promise<string> {
  const name = nameOfFiles(files, MODALITIES[modality].name, date(new Date()));
  const dataset = await makeDataset(orgId, name);
  arrive({
    datasetId: dataset.id,
    kinds,
    modality,
    looks,
    left,
    labels,
    tables,
    about,
  });
  startUpload(dataset, files, [], about);
  return dataset.id;
}

/**
 * Makes a dataset from files and sends them. Tables and archives come back, because people look
 * inside before there is a dataset for them. `labels` are other files, which a dataset cannot hold.
 */
export async function intake(
  orgId: string,
  found: FoundFile[],
  labels: FoundFile[] = [],
): Promise<{ datasetId: string } | { tables: Tables }> {
  const files = await bundled(found);
  if (await isList(files)) return { tables: { files, isText: true } };
  const place = { org_id: orgId };
  const sorted = sortOut(files, await check(files, place));
  const packed = await onlyPacked(sorted, place);
  if (packed && "table" in packed) return { tables: { files: [packed.table] } };
  if (packed) {
    const { archives, kinds, looks, about, answers, others: tables } = packed;
    const modality = mostOf(kinds);
    if (!modality)
      throw new Error(packed.left.join(". ") || "There are no files in these archives");
    const left = [...(labels.length ? [withLabels(labels)] : []), ...packed.left];
    const more = { labels: [...labels, ...answers], tables, about };
    const shown = looksOf(looks, LOOKS);
    return {
      datasetId: await begin(orgId, archives, { modality, kinds, looks: shown, left, ...more }),
    };
  }
  const others = tablesIn(sorted);
  const { measured, hasTime } = sorted;
  if (measured.length && !others.length && measured.length === withoutNotes(sorted).length)
    return { tables: { files: measured, measured: { hasTime } } };
  const modality = mostOf(sorted.kinds);
  if (!modality) throw new Error(leftOut(sorted).join(". ") || "There are no files in it");
  const { kinds, by } = sorted;
  const left = [...(labels.length ? [withLabels(labels)] : []), ...leftOut(sorted)];
  const { about, answers, others: tables } = await partTables(others, by.new);
  // What the answers say becomes tags of the items, and a project can take them for its questions.
  const more = { labels: [...labels, ...answers], tables, about };
  return { datasetId: await begin(orgId, by.new, { modality, kinds, left, ...more }) };
}
