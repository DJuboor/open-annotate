/** What would happen to files before anything is sent: which can be labeled, and why others cannot. */
import { http, type Schemas } from "@/api/client";
import { bytes, listed, plural } from "@/lib/format";
import { pack } from "@/pages/projects/import/pack";
import type { FoundFile, ItemLook, Modality } from "@/ui";
import { scansAmong } from "../scans";
import type { Outgoing } from "../uploads";

type Verdict = Schemas["UploadVerdict"];

/** Files with many items inside. */
export const TABLE = /\.((csv|tsv|jsonl|ndjson)(\.(gz|bz2|xz))?|xlsx?|xlsb|ods|parquet|zip)$/i;
/** Tables that can also be one recording, with a row for each moment. */
export const SHEET = /\.(csv|tsv|txt|jsonl|ndjson|parquet|xlsx?|xlsb|ods)$/i;
const WORKBOOK = /\.(xlsx?|xlsb|ods)$/i;
/** Archives that neither this page nor the server can open. */
const CLOSED = /\.(7z|rar|tar|t?gz|t?bz2?|t?xz|zst)$/i;
/** Texts that cannot be opened, but that the program they are from can save in another way. */
const OLD_TEXT = /^(docm?|rtf|msg|pptx?|odp|pages)$/i;
/** What people read about the files beside it, and nobody labels. */
const NOTE = /(^|\/)((read.?me|licen[cs]e|guidelines?|instructions?)[^/]*|[^/]+\.md)$/i;
const FILE_OF_TEXT = /\.txt$/i;
const TOGETHER = 5000;
const NOTES = 3; // more texts than these are a collection
const ABOUT = 5; // each text among more files of other kinds than this is a note about them
const START = 64 * 1024;
const BOOKS = 8 * 1024 * 1024; // of Excel files, which say something only as a whole
const PLACES = 50;
/** The list of drives in a data set with the layout of nuScenes, beside its other tables. */
const SCENES = /(^|\/)(v\d[^/]*|annotation)\/scene\.json$/;
const LARGEST = 4e9; // of an archive that this page can make

/**
 * The tables of nuScenes say which files make a drive, so they stay together in one archive, which
 * the server takes apart.
 */
async function withScenes(files: FoundFile[]): Promise<FoundFile[]> {
  const scenes = files.find((f) => SCENES.test(f.path));
  if (!scenes) return files;
  const root = scenes.path.replace(SCENES, "$1");
  const parts = files.filter((f) => f.path.startsWith(root));
  const size = parts.reduce((sum, f) => sum + f.file.size, 0);
  if (size > LARGEST)
    throw new Error(
      `This nuScenes folder has ${bytes(size)}, and a browser can pack up to ${bytes(LARGEST)}. Import it from a bucket, or add a ZIP for a part of its drives`,
    );
  const path = `${root.replace(/\/$/, "").split("/").pop() || "nuscenes"}.zip`;
  const inside = parts.map(({ path, file }) => ({ path: path.slice(root.length), file }));
  const packed = { path, file: new File([await pack(inside)], path) };
  return [packed, ...files.filter((f) => !f.path.startsWith(root))];
}

/**
 * PhysioNet records are a header and files with its signals, which are one item together: they are
 * packed into one file here. A long record can name headers of its segments instead, each with
 * files of its own. Notes beside them, such as .atr, are labels and come in as those.
 */
export async function bundled(found: FoundFile[]): Promise<FoundFile[]> {
  const files = await withScenes(found);
  const headers = files.filter((f) => /\.hea$/i.test(f.path));
  if (!headers.length) return files;
  const by = new Map(files.map((f) => [f.path, f]));
  const gone = new Set<string>();
  const packed = new Map<string, FoundFile>();
  const about = new Map<string, { isSplit: boolean; parts: string[] }>();
  for (const { path, file } of headers) {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const lines = (await file.text()).split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
    const [record = "", ...names] = lines.map((l) => l.trim().split(/\s+/)[0]!);
    const isSplit = record.includes("/");
    const parts = [...new Set(names)].map((name) => folder + name + (isSplit ? ".hea" : ""));
    about.set(path, { isSplit, parts: parts.filter((part) => by.has(part)) });
  }
  const segments = new Set([...about.values()].flatMap((r) => (r.isSplit ? r.parts : [])));
  for (const { path, file } of headers) {
    const own = about.get(path)!.parts;
    const parts = new Set(own.flatMap((part) => [part, ...(about.get(part)?.parts ?? [])]));
    if (!parts.size || segments.has(path)) continue;
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const inside = [{ path: path.slice(folder.length), file }];
    for (const part of parts) {
      gone.add(part);
      inside.push({ path: part.slice(folder.length), file: by.get(part)!.file });
    }
    packed.set(path, { path, file: new File([await pack(inside)], path) });
    const record = path.replace(/\.hea$/i, ".");
    for (const f of files) if (f.path.startsWith(record) && f.path !== path) gone.add(f.path);
  }
  return files.flatMap((f) => packed.get(f.path) ?? (gone.has(f.path) ? [] : f));
}

/** The part of a table that tells what it holds: its first rows, how Parquet ends, or all of it. */
async function startOf({ path, file }: FoundFile): Promise<string> {
  let part = WORKBOOK.test(path) ? file : file.slice(0, START);
  if (/\.parquet$/i.test(path)) {
    const end = new DataView(await file.slice(-8).arrayBuffer());
    const length = end.byteLength === 8 ? end.getUint32(0, true) + 8 : 0;
    part = file.slice(-Math.min(1_000_000, Math.max(length, 8)));
  }
  const bytes = new Uint8Array(await part.arrayBuffer());
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192)
    text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
}

/** Whether files are a single one with a text in each line. Empty lines set the parts of one apart. */
export async function isList(files: FoundFile[]): Promise<boolean> {
  const [only, another] = files;
  if (!only || another || !FILE_OF_TEXT.test(only.path)) return false;
  const lines = (await only.file.slice(0, START).text()).trim().split(/\r?\n/);
  return lines.length > 1 && lines.every((line) => line.trim());
}

/** The dataset that files are for or, before there is one, the organization. */
export type Place = { dataset_id: string } | { org_id: string };

/** Asks the server about files. */
export async function check(files: FoundFile[], place: Place): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  const seen = new Set<string>();
  // The first table of a folder answers for the others with the same ending.
  let room = BOOKS;
  const starts = files.map((f) => {
    const place = SHEET.test(f.path) && f.path.replace(/[^/]*(?=\.\w+$)/, "");
    if (!place || seen.has(place) || seen.size === PLACES) return undefined;
    if (WORKBOOK.test(f.path)) {
      if (f.file.size > room) return undefined;
      room -= f.file.size;
    }
    seen.add(place);
    return startOf(f);
  });
  for (let from = 0; from < files.length; from += TOGETHER) {
    const body = {
      files: await Promise.all(
        files.slice(from, from + TOGETHER).map(async ({ path, file }, i) => ({
          name: path,
          size: file.size,
          start: await starts[from + i],
        })),
      ),
    };
    const { data } =
      "dataset_id" in place
        ? await http.POST("/datasets/{dataset_id}/uploads/check", { params: { path: place }, body })
        : await http.POST("/orgs/{org_id}/uploads/check", { params: { path: place }, body });
    verdicts.push(...data!);
  }
  const scans = await scansAmong(files);
  return Promise.all(
    verdicts.map(async (v, i) => {
      if (v.verdict === "too_large") return v;
      const file = files[i]!;
      // The server judges by names, which files from a scanner often do not have.
      if (scans.has(file))
        return v.modality === "volume" ? v : { verdict: "new", modality: "volume" };
      if (!/\.zip$/i.test(file.path) || (await isDrive(file.file))) return v;
      return { ...v, verdict: "unsupported", modality: null };
    }),
  );
}

const NAMES = 4 * 1024 * 1024; // the list of files at the end of a ZIP is shorter than this

/** Whether a ZIP holds the scans of a drive, which are one item together. */
export async function isDrive(file: Blob): Promise<boolean> {
  const end = new DataView(await file.slice(Math.max(0, file.size - NAMES)).arrayBuffer());
  const letters = new TextDecoder("latin1");
  let hasScans = false;
  for (let at = 0; at + 46 < end.byteLength; at++) {
    if (end.getUint32(at) !== 0x504b0102) continue; // where an entry of the list begins
    const length = Math.min(end.getUint16(at + 28, true), end.byteLength - at - 46);
    const name = letters.decode(new Uint8Array(end.buffer, at + 46, length));
    if (SCENES.test(name)) return false; // many drives, each an item
    hasScans ||= /\.(bin|pcd|ply|las|laz)$/i.test(name);
    at += 45 + length;
  }
  return hasScans;
}

export interface Sorted {
  by: Record<Verdict["verdict"], Outgoing[]>;
  /** A few texts about the other files, such as classes.txt, which nobody labels. */
  notes: Outgoing[];
  /** How many of each kind are new or changed. */
  kinds: Partial<Record<Modality, number>>;
  /** Tables that hold measurements over time and could also be read as a list of items. */
  measured: Outgoing[];
  /** Whether all of them say when each value was measured. */
  hasTime: boolean;
}

/** A README and the like above folders that hold all other files. Beside texts it is one of them. */
function above(texts: Outgoing[], files: Outgoing[]): Outgoing[] {
  const notes = texts.filter(isNote);
  const others = files.filter((f) => !isNote(f));
  if (!others.length || notes.length > NOTES) return [];
  return notes.filter(({ path }) => {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    return others.every((f) => f.path.startsWith(folder) && f.path.includes("/", folder.length));
  });
}

export function sortOut(files: FoundFile[], verdicts: Verdict[]): Sorted {
  const by: Sorted["by"] = { new: [], changed: [], same: [], unsupported: [], too_large: [] };
  const kinds: Sorted["kinds"] = {};
  const measured: Outgoing[] = [];
  const texts: Outgoing[] = [];
  let hasTime = true;
  verdicts.forEach(({ verdict, modality, has_time }, i) => {
    let file: Outgoing = files[i]!;
    if (modality === "volume") file = { ...file, isScan: true };
    if (modality === "series" && SHEET.test(file.path)) {
      file = { ...file, modality };
      measured.push(file);
      hasTime &&= has_time !== false;
    }
    by[verdict].push(file);
    if (modality === "text" && verdict === "new") texts.push(file);
    if (modality && (verdict === "new" || verdict === "changed"))
      kinds[modality] = (kinds[modality] ?? 0) + 1;
  });
  const isAbout = texts.length <= NOTES && by.new.length > texts.length * (ABOUT + 1);
  const notes = isAbout ? texts : above(texts, by.new);
  if (notes.length) {
    by.new = by.new.filter((f) => !notes.includes(f));
    kinds.text! -= notes.length;
    if (!kinds.text) delete kinds.text;
  }
  return { by, notes, kinds, measured, hasTime };
}

export const isNote = ({ path }: { path: string }): boolean => NOTE.test(path);

/** The new files without a few notes about them, such as a README beside a table. */
export function withoutNotes({ by }: Sorted): Outgoing[] {
  const others = by.new.filter((f) => !isNote(f));
  return by.new.length - others.length > NOTES ? by.new : others;
}

export const mostOf = (kinds: Sorted["kinds"]): Modality | undefined =>
  (Object.entries(kinds) as [Modality, number][]).sort((a, b) => b[1] - a[1])[0]?.[0];

/** The endings of files that are left out, and how else to save those of texts. */
export function endingsOf(endings: string[]): string {
  const old = endings.filter((e) => OLD_TEXT.test(e));
  const named = [...endings]
    .sort((a, b) => Number(!a) - Number(!b))
    .slice(0, 8)
    .map((e) => (/^\w+$/.test(e) ? `.${e}` : e || "without an ending"));
  const way = listed(old.map((e) => `.${e}`));
  return `${named.join(", ")}${way && `. Save ${way} files as .docx or PDF to label them`}`;
}

const endingOf = ({ path }: FoundFile) => path.match(/[^/]\.(\w+)$/)?.[1]?.toLowerCase() ?? "";

/** Tables and archives between files of other kinds, which hold items of their own. */
export const tablesIn = ({ by }: Sorted): Outgoing[] =>
  by.unsupported.filter((f) => TABLE.test(f.path));

/** Why some files are left out, in words. */
export function leftOut({ by, notes }: Sorted): string[] {
  const { too_large } = by;
  const names = (files: FoundFile[]) => files.map((f) => f.path.replace(/^.*\//, ""));
  const others = by.unsupported.filter((f) => !TABLE.test(f.path));
  const closed = others.filter((f) => CLOSED.test(f.path));
  const unsupported = others.filter((f) => !closed.includes(f));
  const areBig = too_large.some((f) => CLOSED.test(f.path) || /\.zip$/i.test(f.path));
  return [
    notes.length > 0 &&
      `${plural(notes.length, "text is", "texts are")} left out as notes about the ${by.new.length} other files: ${listed(names(notes))}`,
    closed.length > 0 &&
      `${listed(names(closed.slice(0, 5)))} cannot be opened here. Unpack ${closed.length === 1 ? "it, and drop the folder with what was in it" : "them, and drop the folders with what was in them"}`,
    unsupported.length > 0 &&
      `${plural(unsupported.length, "file is", "files are")} left out, because this kind cannot be labeled: ${endingsOf([...new Set(unsupported.map(endingOf))])}`,
    too_large.length > 0 &&
      `${plural(too_large.length, "file is", "files are")} too large for this installation: ${too_large
        .slice(0, 3)
        .map((f) => f.path)
        .join(
          ", ",
        )}${areBig ? ". Unpack archives, and drop the folder with what was in them" : ""}`,
  ].filter((text) => text !== false);
}

const SHOWN = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;

/** The first files as pictures, straight from the computer. Release them when they are gone. */
export function looksOf(files: FoundFile[], most: number): ItemLook[] {
  return files
    .filter((f) => SHOWN.test(f.path))
    .slice(0, most)
    .map((f) => ({ modality: "image", thumb_url: URL.createObjectURL(f.file), preview: null }));
}

/** What to call a dataset made from files: their folder, their only name, or what they are. */
export function nameOfFiles(files: FoundFile[], kind: string, day: string): string {
  const folders = new Set(files.map((f) => (f.path.includes("/") ? f.path.split("/", 1)[0]! : "")));
  const [folder] = folders;
  if (folders.size === 1 && folder) return folder;
  if (files.length === 1) return files[0]!.path.replace(/^.*\//, "").replace(/\.\w+$/, "");
  return `${kind}, ${day}`;
}
