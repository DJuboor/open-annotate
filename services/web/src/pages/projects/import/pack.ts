/**
 * Puts files into ZIP archives without compressing them, and adds files to one that exists. The
 * files stay on disk until they are sent: an archive is a Blob made of parts.
 */
import type { FoundFile } from "@/ui";

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

async function crcOf(file: Blob): Promise<number> {
  let crc = 0xffffffff;
  for (let at = 0; at < file.size; at += 8 << 20) {
    const part = new Uint8Array(await file.slice(at, at + (8 << 20)).arrayBuffer());
    for (const byte of part) crc = TABLE[(crc ^ byte) & 255]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Numbers of 2 or 4 bytes, the way ZIP writes them. */
function fields(...values: [bytes: 2 | 4, value: number][]): Uint8Array<ArrayBuffer> {
  const view = new DataView(new ArrayBuffer(values.reduce((sum, [n]) => sum + n, 0)));
  let at = 0;
  for (const [n, value] of values) {
    if (n === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += n;
  }
  return new Uint8Array(view.buffer);
}

const UTF8 = 0x0800;
const DATE = 0x5821; // a fixed day, because nobody reads it

interface Directory {
  /** Where the list of files starts, which is where new files go. */
  at: number;
  list: Blob;
  count: number;
}

async function add(before: Blob, directory: Directory, files: FoundFile[]): Promise<Blob> {
  const parts: BlobPart[] = [before];
  const list: BlobPart[] = [directory.list];
  let at = directory.at;
  let listSize = directory.list.size;
  for (const { path, file } of files) {
    const name = new TextEncoder().encode(path);
    const about = fields(
      [2, 20],
      [2, UTF8],
      [2, 0],
      [2, 0],
      [2, DATE],
      [4, await crcOf(file)],
      [4, file.size],
      [4, file.size],
      [2, name.length],
      [2, 0],
    );
    parts.push(fields([4, 0x04034b50]), about, name, file);
    const place = fields([2, 0], [2, 0], [2, 0], [4, 0], [4, at]);
    list.push(fields([4, 0x02014b50], [2, 20]), about, place, name);
    at += 4 + about.length + name.length + file.size;
    listSize += 6 + about.length + place.length + name.length;
  }
  const count = directory.count + files.length;
  const end = fields(
    [4, 0x06054b50],
    [2, 0],
    [2, 0],
    [2, count],
    [2, count],
    [4, listSize],
    [4, at],
    [2, 0],
  );
  return new Blob([...parts, ...list, end], { type: "application/zip" });
}

export const pack = (files: FoundFile[]): Promise<Blob> =>
  add(new Blob([]), { at: 0, list: new Blob([]), count: 0 }, files);

/** The list of files of an archive, or null when this is none, or one of more than 4 GB. */
async function directoryOf(archive: Blob): Promise<Directory | null> {
  const start = Math.max(0, archive.size - 65_557);
  const tail = new DataView(await archive.slice(start).arrayBuffer());
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) !== 0x06054b50) continue;
    const count = tail.getUint16(i + 10, true);
    const size = tail.getUint32(i + 12, true);
    const at = tail.getUint32(i + 16, true);
    if (count === 0xffff || at === 0xffffffff || at + size > start + i) return null;
    return { at, list: archive.slice(at, at + size), count };
  }
  return null;
}

/** The files in an archive by their path. Each is read when somebody asks for all or `few` of it. */
export type Packed = Map<string, (few?: number) => Promise<Blob>>;

export async function filesIn(archive: Blob): Promise<Packed | null> {
  const directory = await directoryOf(archive);
  if (!directory) return null;
  const bytes = await directory.list.arrayBuffer();
  const view = new DataView(bytes);
  const files: Packed = new Map();
  for (let at = 0; at + 46 <= view.byteLength && view.getUint32(at, true) === 0x02014b50; ) {
    const [name, extra, comment] = [28, 30, 32].map((n) => view.getUint16(at + n, true));
    const isPacked = view.getUint16(at + 10, true) === 8;
    const [size, start] = [view.getUint32(at + 20, true), view.getUint32(at + 42, true)];
    files.set(new TextDecoder().decode(new Uint8Array(bytes, at + 46, name)), (few) =>
      unpack(archive, start, size, isPacked, few),
    );
    at += 46 + name! + extra! + comment!;
  }
  return files;
}

/** Unpacks a file. With `few`, only its beginning: about as many bytes, and at least half. */
async function unpack(
  archive: Blob,
  at: number,
  size: number,
  isPacked: boolean,
  few = Number.POSITIVE_INFINITY,
): Promise<Blob> {
  const about = new DataView(await archive.slice(at, at + 30).arrayBuffer());
  const start = at + 30 + about.getUint16(26, true) + about.getUint16(28, true);
  const data = archive.slice(start, start + Math.min(size, few));
  if (!isPacked) return data;
  const bytes = await data.arrayBuffer();
  const unpacking = new DecompressionStream("deflate-raw");
  if (size <= few) return new Response(new Response(bytes).body!.pipeThrough(unpacking)).blob();
  // What is cut off has no end to wait for, so it is read until there is enough.
  unpacking.writable
    .getWriter()
    .write(new Uint8Array(bytes))
    .catch(() => {});
  const reader = unpacking.readable.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let have = 0; have < few / 2; have += parts.at(-1)!.length) {
    parts.push((await reader.read()).value!);
  }
  void reader.cancel();
  return new Blob(parts);
}

/** The same archive with more files, or null when it cannot be read here. */
export async function addTo(archive: Blob, files: FoundFile[]): Promise<Blob | null> {
  if (!files.length) return archive;
  const directory = await directoryOf(archive);
  return directory && add(archive.slice(0, directory.at), directory, files);
}
