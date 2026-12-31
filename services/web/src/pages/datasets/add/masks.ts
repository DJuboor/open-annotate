/**
 * Finds masks among pictures: labels that are pictures themselves, whose pixels say what is where.
 * Their names say which photo they belong to, in the ways that formats/masks.py on the server knows.
 */
import type { FoundFile } from "@/ui";
import { areFew, pixelsOf } from "./pixels";

export interface Picture {
  path: string;
  /** The file itself, or the archive that it is in. */
  from: FoundFile;
  open: () => Promise<Blob>;
}

const FEW = 20;
const LOOK = 3;
/** Folders, also with a word before it: "train_masks" belongs to "train" or "train_images". */
const OF_MASKS =
  /^(.*?)[ _-]?(masks?|labels?|annotations?|annots?|gt|gtfine|gtcoarse|ground[ _-]?truths?|segs?|segmentations?|segmentation(class|object)(aug)?|semantic|instances?)$/i;
const OF_PHOTOS =
  /^(.*?)[ _-]?(images?|imgs?|jpegimages|photos?|pictures?|leftimg8bit|inputs?|rgb)$/i;
const ENDING =
  /(_gt(fine|coarse))?[ ._-](labelids|labeltrainids|instanceids|instancetrainids|colou?r|masks?|seg|segmentation|labels?|gt)$/i;
const PART = /^(train|training|val|valid|validation|test|testing|dev)$/i;
/** A picture for each frame of a video, as in DAVIS, which is no label of a photo. */
const FRAME = /(^|\/)Annotations\/.*[^/]\/\d+\.\w+$/;

interface Place {
  picture: Picture;
  parent: string;
  /** The folder that is called like one of masks. */
  root: string;
  /** Its folders without the words for masks and photos. */
  folder: string;
  part: string;
  stem: string;
  ending: string;
}

function placeOf(picture: Picture, above: number): Place {
  const parts = picture.path.split("/");
  const stem = parts.pop()!.replace(/\.\w+$/, "");
  let root = "";
  const kept: string[] = [];
  for (const folder of parts.slice(above)) {
    const [masks, photos] = [OF_MASKS.exec(folder), OF_PHOTOS.exec(folder)];
    if (masks || photos) root = masks ? folder : "";
    const word = masks || photos ? (masks ?? photos)![1]! : folder;
    if (word) kept.push(word);
  }
  // In our own export these hold the whole keys of items, also "semantic/photos/1.png".
  if (/^(semantic|instance)$/.test(parts[above] ?? "")) root = parts[above]!;
  const ending = (ENDING.exec(stem) ?? /_L$/.exec(stem))?.[0] ?? "";
  return {
    picture,
    parent: parts.join("/"),
    root,
    folder: kept.join("/"),
    part: kept.filter((k) => PART.test(k)).join("/"),
    stem: stem.toLowerCase(),
    ending: ending.length < stem.length ? ending.toLowerCase() : "",
  };
}

/** How many folders all of these are in. */
function aboveOf(pictures: Picture[]): number {
  const folders = pictures.map((p) => p.path.split("/").slice(0, -1));
  let n = 0;
  while (folders.every((f) => n < f.length && f[n] === folders[0]![n])) n++;
  return n;
}

function grouped<T>(all: T[], keyOf: (each: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const each of all) {
    const key = keyOf(each);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) group.push(each);
    else groups.set(key, [each]);
  }
  return groups;
}

/** Finds the photo of a mask by its name, or as the only one in the folder beside its own. */
function photosOf(places: Place[]): (mask: Place) => Place | undefined {
  const photos = places.filter((p) => !p.root);
  const nameOf = (p: Place) => p.stem.replace(/_leftimg8bit$/, "");
  const byPlace = grouped(photos, (p) => `${p.folder}/${nameOf(p)}`);
  const byName = grouped(photos, nameOf);
  const byFolder = grouped(photos, (p) => p.folder);
  return (mask) => {
    const base = mask.stem.slice(0, mask.stem.length - mask.ending.length);
    for (const name of new Set([mask.stem, base])) {
      for (const some of [byPlace.get(`${mask.folder}/${name}`), byName.get(name)?.slice(0, FEW)]) {
        const found = some?.find(
          (p) =>
            p !== mask && p.part === mask.part && (name !== mask.stem || p.parent !== mask.parent),
        );
        if (found) return found;
      }
    }
    const beside = mask.root ? byFolder.get(mask.folder) : undefined;
    return beside?.length === 1 ? beside[0] : undefined;
  };
}

/** Whether a picture has the few colors of a mask. Null where the browser cannot open its kind. */
async function isDrawn({ path, open }: Picture): Promise<boolean | null> {
  const file = await open();
  const pixels = file.size ? await pixelsOf(file) : null;
  return pixels ? areFew(pixels) : file.size && /\.tiff?$/i.test(path) ? null : false;
}

/** Whether all of the first pictures look like masks. */
export async function areDrawn(pictures: Picture[]): Promise<boolean> {
  for (const picture of pictures.slice(0, LOOK))
    if ((await isDrawn(picture)) === false) return false;
  return pictures.length > 0;
}

/**
 * The pictures that are certain to be masks of others here: all of the first ones belong to a
 * photo by name and have few colors. Where names do not say which of two are the masks, only one
 * of them may have few colors.
 */
export async function masksAmong(pictures: Picture[]): Promise<Picture[]> {
  if (pictures.length < 2) return [];
  const above = aboveOf(pictures);
  const places = pictures.map((p) => placeOf(p, above));
  const photoOf = photosOf(places);
  const found: Picture[] = [];
  const named = grouped(places, (p) =>
    p.root ? `${p.root}/` : p.ending && photoOf(p) ? p.ending : null,
  );
  for (const group of named.values()) {
    const masks = group.map((p) => p.picture);
    if (group.slice(0, FEW).every(photoOf) && (await areDrawn(masks))) found.push(...masks);
  }
  if (!found.length) found.push(...(await inOtherFolders(places, photoOf)));
  return found.every((p) => FRAME.test(p.path)) ? [] : found;
}

/** Masks in a folder whose name does not say so. */
async function inOtherFolders(
  places: Place[],
  photoOf: (mask: Place) => Place | undefined,
): Promise<Picture[]> {
  const found: Picture[] = [];
  const alone = new Set(places.filter((p) => !photoOf(p)).map((p) => p.parent));
  const pairs = grouped(places, (p) => {
    const photo = photoOf(p);
    if (!photo || alone.has(p.parent)) return null;
    const [a, b] = [p.parent.split("/"), photo.parent.split("/")];
    while (a.length && b.length && a.at(-1) === b.at(-1)) {
      a.pop();
      b.pop();
    }
    return `${a.join("/")}\n${b.join("/")}`;
  });
  for (const group of pairs.values()) {
    let isCertain = true;
    for (const p of group.slice(0, LOOK)) {
      isCertain &&=
        (await isDrawn(p.picture)) === true && (await isDrawn(photoOf(p)!.picture)) === false;
      if (!isCertain) break;
    }
    if (isCertain) found.push(...group.map((p) => p.picture));
  }
  return found;
}
