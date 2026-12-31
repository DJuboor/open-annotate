/**
 * Files of medical images, before they are sent. A scan is hundreds of DICOM files, often without
 * an ending, so they are known by how they begin, and travel together as a TAR.
 */
import type { FoundFile } from "@/ui";

const START = 132; // bytes that say whether a file is DICOM
const TOGETHER = 64;
const PARCEL = 64 * 1024 * 1024;
const NIFTI = /\.nii(\.gz)?$/i;
/** Names that no file of a scan has. */
const OTHER =
  /\.(jpe?g|png|webp|gif|avif|bmp|tiff?|heic|mp4|mov|webm|mkv|avi|wav|mp3|flac|m4a|ogg|txt|md|csv|tsv|jsonl?|ndjson|manifest|parquet|pdf|xml|html?|docx?|xlsx?|pcd|ply|las|laz|bin|py|zip)$/i;

const startOf = async (file: Blob, size: number) =>
  new Uint8Array(await file.slice(0, size).arrayBuffer());

const isDicom = (start: Uint8Array): boolean =>
  String.fromCharCode(...start.subarray(128, 132)) === "DICM" ||
  // Old files begin at once with the group 8, or 2, and a type of two letters.
  ((start[0] === 8 || start[0] === 2) &&
    start[1] === 0 &&
    start[3] === 0 &&
    /^[A-Z]{2}$/.test(String.fromCharCode(...start.subarray(4, 6))));

/** Which of some files belong to medical images. */
export async function scansAmong(files: FoundFile[]): Promise<Set<FoundFile>> {
  const found = new Set<FoundFile>();
  const maybe = files.filter(({ path }) => !OTHER.test(path));
  for (let from = 0; from < maybe.length; from += TOGETHER) {
    await Promise.all(
      maybe.slice(from, from + TOGETHER).map(async (f) => {
        if (NIFTI.test(f.path) || isDicom(await startOf(f.file, START))) found.add(f);
      }),
    );
  }
  const zips = files.filter(({ path }) => /\.zip$/i.test(path));
  for (const zip of zips) if (await holdsScans(zip.file)) found.add(zip);
  return found;
}

/** Whether one of the first files in a ZIP belongs to a medical image. */
export async function holdsScans(file: Blob): Promise<boolean> {
  let at = 0;
  for (let n = 0; n < 40; n++) {
    const start = await startOf(file.slice(at), 65_536);
    const head = new DataView(start.buffer);
    if (start.length < 30 || head.getUint32(0) !== 0x504b0304) return false;
    const [names, extra] = [head.getUint16(26, true), head.getUint16(28, true)];
    const name = new TextDecoder().decode(start.subarray(30, 30 + names));
    if (NIFTI.test(name)) return true;
    const packed = start.subarray(30 + names + extra);
    if (!OTHER.test(name) && !name.endsWith("/") && packed.length) {
      const isStored = head.getUint16(8, true) === 0;
      if (isDicom(isStored ? packed : await unpackedStart(packed))) return true;
    }
    // Files that were written in one go say how long they are only after their content.
    const size = head.getUint32(18, true);
    if (head.getUint16(6, true) & 8 && !size) return false;
    at += 30 + names + extra + size;
  }
  return false;
}

/** The first bytes of something that was packed, from its beginning. */
async function unpackedStart(packed: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  try {
    return (await reader.read()).value ?? new Uint8Array();
  } catch {
    return new Uint8Array(); // it is not packed in the way that browsers know
  } finally {
    reader.cancel().catch(() => {});
  }
}

// --- On their way ----------------------------------------------------------------------------

export interface Parcel {
  name: string;
  file: Blob;
  files: number;
}

/** Puts files together until they are large enough for a request. A ZIP goes as it is. */
export function parcelsOf(files: FoundFile[]): Parcel[] {
  const parcels: Parcel[] = [];
  let parts: BlobPart[] = [];
  let [size, count] = [0, 0];
  const close = () => {
    if (count) {
      const file = new Blob([...parts, new Uint8Array(1024)]);
      parcels.push({ name: "scans.tar", file, files: count });
    }
    parts = [];
    [size, count] = [0, 0];
  };
  for (const { path, file } of files) {
    if (/\.zip$/i.test(path)) {
      parcels.push({ name: path, file, files: 1 });
      continue;
    }
    if (size && size + file.size > PARCEL) close();
    parts.push(...entryOf(path, file));
    size += file.size;
    count++;
  }
  close();
  return parcels;
}

/** A file in a TAR. A blob of blobs reads them only when it is sent, so large folders fit. */
function entryOf(path: string, file: File): BlobPart[] {
  const name = new TextEncoder().encode(path);
  const parts: BlobPart[] = [];
  if (name.length > 100) {
    // GNU's way to give a long name: an entry of its own that holds it.
    parts.push(header("././@LongLink", name.length + 1, "L"), name);
    parts.push(new Uint8Array(512 - (name.length % 512)));
  }
  parts.push(header(path, file.size, "0"), file, new Uint8Array((512 - (file.size % 512)) % 512));
  return parts;
}

function header(path: string, size: number, type: string): Uint8Array<ArrayBuffer> {
  const block = new Uint8Array(512);
  const write = (at: number, text: string) => block.set(new TextEncoder().encode(text), at);
  block.set(new TextEncoder().encode(path).subarray(0, 100));
  write(100, "0000644\0");
  write(108, "0000000\0");
  write(116, "0000000\0");
  // Eight gigabytes and more do not fit into these digits, and not into a request either.
  write(124, `${size.toString(8).padStart(11, "0")}\0`);
  write(136, "00000000000\0");
  write(148, "        "); // the sum counts as spaces
  write(156, type);
  write(257, "ustar  \0");
  const sum = block.reduce((a, b) => a + b, 0);
  write(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}
