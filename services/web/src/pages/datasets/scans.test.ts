import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { FoundFile } from "@/ui";
import { holdsScans, parcelsOf, scansAmong } from "./scans";

const dicom = () => {
  const bytes = new Uint8Array(300);
  bytes.set(new TextEncoder().encode("DICM"), 128);
  return bytes;
};
const found = (path: string, ...content: BlobPart[]): FoundFile => ({
  path,
  file: new File(content, path.split("/").at(-1)!),
});

test("files of scanners are known by what they hold, and NIfTI by its name", async () => {
  const scan = found("patient/IM0001", dicom());
  const old = found(
    "patient/00000001",
    new Uint8Array([8, 0, 5, 0]),
    "CS",
    new Uint8Array([10, 0]),
  );
  const volume = found("ct.nii.gz", "x");
  const others = [found("patient/DIRNOTE", "read me"), found("a.jpg", dicom())];
  const scans = await scansAmong([scan, old, volume, ...others]);
  expect(scans).toEqual(new Set([scan, old, volume]));
});

test("a ZIP holds scans when one of its first files does", async () => {
  const head = new DataView(new ArrayBuffer(30));
  head.setUint32(0, 0x504b0304);
  head.setUint32(18, 300, true);
  head.setUint16(26, 6, true);
  expect(await holdsScans(new Blob([head, "a/IM01", dicom()]))).toBe(true);
  expect(await holdsScans(new Blob([head, "a/IM01", new Uint8Array(300)]))).toBe(false);
});

test("files travel in a TAR that other programs open, also with long names", async () => {
  const long = `${"study of the abdomen/".repeat(7)}IM0002`;
  const [parcel, ...more] = parcelsOf([found("a/IM0001", "one"), found(long, "x".repeat(512))]);
  expect(more).toEqual([]);
  expect(parcel!.files).toBe(2);
  const folder = mkdtempSync(join(tmpdir(), "oa-tar-"));
  const tar = join(folder, "scans.tar");
  writeFileSync(tar, new Uint8Array(await parcel!.file.arrayBuffer()));
  execFileSync("tar", ["-xf", tar, "-C", folder]);
  expect(readFileSync(join(folder, "a/IM0001"), "utf8")).toBe("one");
  expect(readFileSync(join(folder, long), "utf8")).toBe("x".repeat(512));
});
