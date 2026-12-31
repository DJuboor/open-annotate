/**
 * Opens files that were compressed with gzip, and TAR archives, so that what is in them comes in
 * like a dropped folder. A ZIP stays what it is, because the server opens it.
 */
import type { FoundFile } from "./files";

const TAR = /\.(tar|tgz|tar\.gz)$/i;
const MOST = 2 ** 31; // bytes that a page can unpack
const BLOCK = 512; // everything in a TAR begins at a multiple of it
const WINDOW = 128 * BLOCK;

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const isHidden = (path: string) => path.split("/").some((part) => part.startsWith("."));

const textIn = (bytes: Uint8Array) => {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
};

/** The files of an archive, as parts of it. Throws when it is damaged. */
async function filesOf(tar: Blob): Promise<{ path: string; part: Blob }[]> {
  const files: { path: string; part: Blob }[] = [];
  let read = { at: 0, bytes: new Uint8Array() };
  let long: string | undefined; // a name for which the next header has no room
  for (let at = 0; at < tar.size; ) {
    if (at + BLOCK > read.at + read.bytes.length) {
      read = { at, bytes: new Uint8Array(await tar.slice(at, at + WINDOW).arrayBuffer()) };
    }
    const head = read.bytes.subarray(at - read.at, at - read.at + BLOCK);
    const field = (from: number, length: number) => textIn(head.subarray(from, from + length));
    if (!head[0]) break; // empty blocks are the end
    const sum = head.reduce((all, byte, i) => all + (i >= 148 && i < 156 ? 32 : byte), 0);
    const size = Number.parseInt(field(124, 12), 8);
    if (sum !== Number.parseInt(field(148, 8), 8) || !(at + BLOCK + size <= tar.size))
      throw new Error("This archive is damaged");
    const part = tar.slice(at + BLOCK, at + BLOCK + size);
    const kind = field(156, 1);
    if (kind === "L") long = textIn(new Uint8Array(await part.arrayBuffer()));
    else if (kind === "x") long = (await part.text()).match(/^\d+ path=(.+)$/m)?.[1];
    else {
      const folder = field(257, 6) === "ustar" ? field(345, 155) : "";
      const path = long ?? (folder && `${folder}/`) + field(0, 100);
      const steps = path.split("/").filter((step) => step && step !== "." && step !== "..");
      if (/^[07]?$/.test(kind) && !path.endsWith("/")) files.push({ path: steps.join("/"), part });
      long = undefined;
    }
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}

async function open(one: FoundFile): Promise<FoundFile[]> {
  const { path, file } = one;
  const isPacked = /\.t?gz$/i.test(path) && !/\.nii\.gz$/i.test(path); // which is a scan
  if ((!isPacked && !TAR.test(path)) || (isPacked && file.size > MOST)) return [one];
  try {
    const plain = isPacked
      ? await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).blob()
      : file;
    if (!TAR.test(path)) {
      const name = path.replace(/\.gz$/i, "");
      return [{ path: name, file: new File([plain], nameOf(name)) }];
    }
    const files = (await filesOf(plain)).filter((f) => !isHidden(f.path));
    const folder = files[0]?.path.replace(/[^/]*$/, "").split("/", 1)[0];
    // Files that are in no folder of their own get one with the name of the archive.
    const isLoose =
      files.length > 1 && !(folder && files.every((f) => f.path.startsWith(`${folder}/`)));
    const above = isLoose ? `${path.replace(TAR, "")}/` : path.slice(0, path.lastIndexOf("/") + 1);
    return files.map((f) => ({ path: above + f.path, file: new File([f.part], nameOf(f.path)) }));
  } catch {
    return [one]; // damaged, so that it is among the files that are left out
  }
}

export const unpacked = async (files: FoundFile[]): Promise<FoundFile[]> =>
  (await Promise.all(files.map(open))).flat();
