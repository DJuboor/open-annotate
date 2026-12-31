import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";
import { unpacked } from "./unpack";

// The files of jsdom have no streams.
Blob.prototype.stream ??= function (this: Blob) {
  return new ReadableStream({
    start: async (stream) => {
      stream.enqueue(new Uint8Array(await this.arrayBuffer()));
      stream.close();
    },
  });
};
const folder = mkdtempSync(join(tmpdir(), "unpack-"));
afterAll(() => rmSync(folder, { recursive: true }));

/** An archive with these files, as another program writes it. */
function archive(mode: string, format: string, names: string[]): File {
  const path = join(folder, "a.tar");
  const code = `
import io, sys, tarfile
with tarfile.open(sys.argv[1], sys.argv[2], format=getattr(tarfile, sys.argv[3])) as tar:
    for name in sys.argv[4:]:
        about = tarfile.TarInfo(name)
        about.type = tarfile.DIRTYPE if name.endswith("/") else tarfile.REGTYPE
        about.size = 0 if name.endswith("/") else len(name.encode())
        tar.addfile(about, io.BytesIO(name.encode()))
`;
  execFileSync("python3", ["-c", code, path, mode, format, ...names]);
  return new File([readFileSync(path)], "a.tar");
}

/** What comes in: each file by its path, and that its content is its own. */
async function look(path: string, file: File): Promise<string[]> {
  const files = await unpacked([{ path, file }]);
  for (const f of files) expect((await f.file.text()).endsWith(f.file.name)).toBe(true);
  return files.map((f) => f.path);
}

it("opens archives with a folder as this folder", async () => {
  const names = [
    "./",
    "./flowers/",
    "./flowers/rose/1.jpg",
    "./flowers/._1.jpg",
    "./flowers/ä.txt",
  ];
  const inside = ["flowers/rose/1.jpg", "flowers/ä.txt"];
  expect(await look("photos.tgz", archive("w:gz", "GNU_FORMAT", names))).toEqual(inside);
  expect(await look("photos.tar", archive("w", "USTAR_FORMAT", names))).toEqual(inside);
});

it("reads names of any length, and names a folder after an archive without one", async () => {
  const long = `${"a-long-name/".repeat(12)}1.jpg`;
  for (const format of ["GNU_FORMAT", "PAX_FORMAT", "USTAR_FORMAT"])
    expect(await look("in/two.tar.gz", archive("w:gz", format, [long, "b/2.jpg"]))).toEqual([
      `in/two/${long}`,
      "in/two/b/2.jpg",
    ]);
});

it("opens a file that is compressed alone, and leaves scans and damaged files as they are", async () => {
  const packed = (text: string, name: string) => new File([gzipSync(text)], name);
  const files = await unpacked([
    { path: "in/a.csv.gz", file: packed("text\nHello", "a.csv.gz") },
    { path: "brain.nii.gz", file: packed("scan", "brain.nii.gz") },
    { path: "b.csv.gz", file: new File(["no"], "b.csv.gz") },
    { path: "c.tar", file: new File(["no archive".repeat(100)], "c.tar") },
  ]);
  expect(files.map((f) => f.path)).toEqual(["in/a.csv", "brain.nii.gz", "b.csv.gz", "c.tar"]);
  expect(await files[0]!.file.text()).toBe("text\nHello");
});
