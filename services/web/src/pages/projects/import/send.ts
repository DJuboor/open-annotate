/** Sorts what people drop into labels and pictures, and sends both. */
import { http } from "@/api/client";
import { put, type Sending, sentAs } from "@/api/storage";
import { opened } from "@/pages/datasets/add/archives";
import { isNote } from "@/pages/datasets/add/check";
import { hasNames, PICTURE, picturesIn } from "@/pages/datasets/add/labels";
import { areDrawn, masksAmong } from "@/pages/datasets/add/masks";
import { scansAmong } from "@/pages/datasets/scans";
import type { FoundFile } from "@/ui";
import { addTo, filesIn, type Packed, pack } from "./pack";

/** Files that can hold labels. */
export const LABELS =
  /\.(jsonl?|ndjson|manifest|geojson|xml|txt|csv|tsv|ya?ml|rttm|uem|ctm|textgrid|eaf|vtt|srt|names|md|ann|conf|nii|nii\.gz|dcm|xlsx?|ods)$|(^|\/)metadata\.parquet$/i;
/** What the server reads to tell masks from the pictures that are sent later, or not at all. */
const NO_MASKS = "pictures-not-masks.txt";
/** The names of pictures and recordings, which say what they are when each class has a folder. */
const FILES = "files.txt";
const TABLE = /\.parquet$/i;
const README = /(^|\/)README/i;
const MOST = 1 << 30; // bytes of an archive with pictures
const isZip = (name: string) => /\.zip$/i.test(name);

export interface Dropped {
  /** One file with every label and the setup of the tool. */
  labels: { name: string; blob: Blob; title: string } | null;
  /** Files that the labels are about. They are sent only when people decide to go on. */
  media: FoundFile[];
  /** Archives with nothing but such files. */
  archives: { file: FoundFile; names: string[] }[];
  /** What is in all archives. */
  packed: Packed;
}

/** What a file or folder is about: "bear_photos-3.json" → "bear photos 3" */
const titleOf = (path: string): string =>
  path
    .split("/")
    .at(-1)!
    .replace(/\.\w+$/, "")
    .replace(/[_-]+/g, " ");

/**
 * Finds out what is what. `config` is a labeling configuration that somebody pasted. With
 * `areLabels`, people said that these are labels, so masks can come without their pictures.
 */
export async function sort(
  dropped: FoundFile[],
  { config = "", areLabels = false } = {},
): Promise<Dropped> {
  const files = await opened(dropped);
  const scans = await scansAmong(files.filter((f) => !isZip(f.path))); // masks on medical images
  const pictures = await picturesIn(files);
  let masks = await masksAmong(pictures);
  if (areLabels && !masks.length && (await areDrawn(pictures))) masks = pictures;
  const withMasks = new Set(masks.map((m) => m.from)); // masks themselves, or archives with them
  // Recordings are Parquet as well, so beside other labels it takes a look.
  const isAlone = !files.some(
    (f) => isZip(f.path) || (LABELS.test(f.path) && !README.test(f.path)),
  );
  const tables = files.filter((f) => TABLE.test(f.path));
  const named = await Promise.all(tables.map((f) => isAlone || hasNames(f.file)));
  const withNames = new Set(tables.filter((_, i) => named[i]));
  const isLabels = (f: FoundFile) =>
    LABELS.test(f.path) || scans.has(f) || withMasks.has(f) || withNames.has(f);
  const texts = files.filter((f) => isLabels(f) && !isZip(f.path));
  if (config.trim()) {
    texts.push({ path: "labeling_config.xml", file: new File([config], "labeling_config.xml") });
  }
  const media = files.filter((f) => !isLabels(f) && !isZip(f.path));
  const archives: Dropped["archives"] = [];
  const packed: Packed = new Map();
  let main: FoundFile | null = null;
  for (const file of files.filter((f) => isZip(f.path))) {
    const inside = await filesIn(file.file);
    for (const [path, read] of inside ?? []) packed.set(path, read);
    const names = inside && [...inside.keys()];
    const hasOnlyTables = names?.some((n) => TABLE.test(n)) && !names.some((n) => PICTURE.test(n));
    const hasLabels =
      !names ||
      withMasks.has(file) ||
      names.some((n) => LABELS.test(n) && !README.test(n)) ||
      (hasOnlyTables && !texts.length);
    if (!hasLabels) archives.push({ file, names });
    else if (!main) main = file;
    else throw new Error("Two of these archives have labels. Move them in one after the other");
  }
  for (const { path } of masks) packed.delete(path);
  const drawn = new Set(masks);
  const photos = pictures.filter((p) => !drawn.has(p));
  if (masks.length && photos.some((p) => p.from !== main)) {
    const list = new File([photos.map((p) => p.path).join("\n")], NO_MASKS);
    texts.push({ path: NO_MASKS, file: list });
  }
  let labels: Dropped["labels"] = null;
  // A dropped folder says more than the files in it, such as "train.csv".
  const title = titleOf(texts[0]?.path.split("/")[0] ?? "");
  if (!main && texts.every(isNote)) {
    const names = mediaNames({ labels, media, archives, packed });
    if (names.some((n) => n.includes("/"))) {
      const from = archives.map((a) => a.file.path).concat(media.map((f) => f.path.split("/")[0]!));
      const title = [...new Set(from)].slice(0, 3).map(titleOf).join(", ");
      labels = { name: FILES, blob: new File([names.join("\n")], FILES), title };
    }
  } else if (main) {
    const blob = await addTo(main.file, texts);
    if (!blob) throw new Error(`${main.path} cannot be opened here. Unpack it and drop the folder`);
    labels = { name: main.path, blob, title: titleOf(main.path) };
  } else if (texts.length === 1) {
    const { path, file } = texts[0]!;
    labels = { name: path, blob: file, title };
  } else if (texts.length) {
    labels = { name: "labels.zip", blob: await pack(texts), title };
  }
  return { labels, media, archives, packed };
}

/** The file that an item is about, where it came along. Tools write other folders than people have. */
export function fileOf({ media, packed }: Dropped, key: string): Promise<Blob> | undefined {
  const files = new Map([
    ...packed,
    ...media.map((m) => [m.path, () => Promise.resolve<Blob>(m.file)] as const),
  ]);
  const nameIn = (path: string) => path.split("/").at(-1);
  const paths = [...files.keys()];
  const path = paths.find((p) => p.endsWith(key)) ?? paths.find((p) => nameIn(p) === nameIn(key));
  return path === undefined ? undefined : files.get(path)!();
}

/** The paths of all files that would come along. */
export const mediaNames = ({ media, archives }: Dropped): string[] => [
  ...media.map((m) => m.path),
  ...archives.flatMap((a) => a.names),
];

export const mediaBytes = ({ media, archives }: Dropped): number =>
  [...media, ...archives.map((a) => a.file)].reduce((sum, f) => sum + f.file.size, 0);

/** Sends one file, unless it was sent before, and returns its address for the API. */
export async function send(
  orgId: string,
  name: string,
  blob: Blob,
  { signal, onProgress }: Sending = {},
): Promise<string> {
  const known = sentAs.get(blob);
  if (known) return known;
  for (let tries = 1; ; tries++) {
    const { data } = await http.POST("/orgs/{org_id}/uploads", {
      params: { path: { org_id: orgId } },
      body: { files: [{ name: name.split("/").at(-1)!, size: blob.size }] },
      signal,
    });
    const target = data![0]!;
    try {
      await put(target, blob, { signal, onProgress });
      return target.uri;
    } catch (error) {
      if (signal?.aborted || tries === 4) throw error;
      await new Promise((done) => setTimeout(done, 1000 * 2 ** tries));
    }
  }
}

/** Sends everything the labels are about, in archives of up to a gigabyte. */
export async function sendMedia(
  orgId: string,
  { media, archives }: Dropped,
  { signal, onProgress }: Sending,
): Promise<string[]> {
  const uris: string[] = [];
  let sent = 0;
  const ship = async (name: string, blob: Blob) => {
    const before = sent;
    uris.push(
      await send(orgId, name, blob, { signal, onProgress: (n) => onProgress?.(before + n) }),
    );
    sent += blob.size;
  };
  for (const { file } of archives) await ship(file.path, file.file);
  let part: FoundFile[] = [];
  let size = 0;
  for (const [i, file] of media.entries()) {
    part.push(file);
    size += file.file.size;
    const next = media[i + 1]?.file.size ?? Number.POSITIVE_INFINITY;
    if (size + next > MOST || part.length === 20_000) {
      await ship("files.zip", await pack(part));
      part = [];
      size = 0;
    }
  }
  return uris;
}
