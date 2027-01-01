import { expect, it, vi } from "vitest";
import { http, type Schemas } from "@/api/client";
import { filesIn } from "@/pages/projects/import/pack";
import type { FoundFile } from "@/ui";
import {
  bundled,
  check,
  isDrive,
  isList,
  leftOut,
  mostOf,
  nameOfFiles,
  sortOut,
  tablesIn,
  withoutNotes,
} from "./check";

const found = (...paths: string[]): FoundFile[] =>
  paths.map((path) => ({ path, file: new File(["x"], path) }));

it("takes the lines of a single file for texts, unless empty ones set its parts apart", async () => {
  const file = (path: string, text: string) => ({ path, file: new File([text], path) });
  expect(await isList([file("ideas.txt", "Draw a cat\nWrite a song\n")])).toBe(true);
  expect(await isList([file("letter.txt", "Dear Kim,\n\nthank you.\n")])).toBe(false);
  expect(await isList([file("one.txt", "Hello\n")])).toBe(false);
  expect(await isList([file("a.txt", "a\nb"), file("b.txt", "a\nb")])).toBe(false);
});

it("says what is left out and why", () => {
  const files = found("a.jpg", "b.jpg", "c.mp4", "notes.doc", "Makefile", "huge.png");
  const sorted = sortOut(files, [
    { verdict: "new", modality: "image" },
    { verdict: "changed", modality: "image" },
    { verdict: "new", modality: "video" },
    { verdict: "unsupported", modality: null },
    { verdict: "unsupported", modality: null },
    { verdict: "too_large", modality: "image" },
  ]);
  expect(sorted.kinds).toEqual({ image: 2, video: 1 });
  expect(mostOf(sorted.kinds)).toBe("image");
  expect(leftOut(sorted)).toEqual([
    "2 files are left out, because this kind cannot be labeled: .doc, without an ending. Save .doc files as .docx or PDF to label them",
    "1 file is too large for this installation: huge.png",
  ]);
  const closed = sortOut(found("day 1.7z", "day 2.zip"), [
    { verdict: "unsupported", modality: null },
    { verdict: "too_large", modality: null },
  ]);
  expect(leftOut(closed)).toEqual([
    "day 1.7z cannot be opened here. Unpack it, and drop the folder with what was in it",
    "1 file is too large for this installation: day 2.zip. Unpack archives, and drop the folder with what was in them",
  ]);
});

it("tells tables from the notes beside them, and names tables between pictures", () => {
  const text = { verdict: "new", modality: "text" } as const;
  const table = { verdict: "unsupported", modality: null } as const;
  const sort = (...paths: string[]) =>
    sortOut(
      found(...paths),
      paths.map((p) =>
        /[ct]sv/.test(p) ? table : /jpg$/.test(p) ? { verdict: "new", modality: "image" } : text,
      ),
    );
  expect(withoutNotes(sort("a/README.md", "a/feedback.csv", "a/guidelines.txt"))).toEqual([]);
  expect(withoutNotes(sort("a.csv", "1.md", "2.md", "3.md", "4.md"))).toHaveLength(4);
  const news = sort("news/README.TXT", "news/sport/1.txt", "news/tech/1.txt");
  expect([news.notes, news.by.new].map((all) => all.length)).toEqual([1, 2]);
  expect(news.kinds).toEqual({ text: 2 });
  expect(sort("a/README.md", "a/1.txt", "a/b/2.txt").notes).toEqual([]);
  expect(sort("README.md", "docs/setup.md").notes).toEqual([]);
  const mixed = sort("feedback.csv", "1.jpg", "reviews.tsv.gz");
  expect(tablesIn(mixed).map((f) => f.path)).toEqual(["feedback.csv", "reviews.tsv.gz"]);
  expect(leftOut(mixed)).toEqual([]);
});

it("takes a few texts among many photos for notes about them", () => {
  const photos = Array.from({ length: 20 }, (_, i) => `harbor/${i}.jpg`);
  const sort = (...paths: string[]) =>
    sortOut(
      found(...paths),
      paths.map((p) => ({ verdict: "new", modality: /jpg$/.test(p) ? "image" : "text" })),
    );
  const walk = sort("harbor/classes.txt", ...photos, "harbor/notes.txt");
  expect(walk.by.new.map((f) => f.path)).toEqual(photos);
  expect(walk.kinds).toEqual({ image: 20 });
  expect(leftOut(walk)).toEqual([
    "2 texts are left out as notes about the 20 other files: classes.txt and notes.txt",
  ]);
  expect(sort("a.jpg", "b.jpg", "a.txt").by.new).toHaveLength(3); // too few to tell
});

it("sees by the names in a ZIP whether it is a drive", async () => {
  const listed = (...names: string[]) =>
    new Blob([
      "what the files hold",
      ...names.map((name) => {
        const entry = new Uint8Array(46 + name.length);
        entry.set([0x50, 0x4b, 1, 2]);
        entry[28] = name.length;
        entry.set(new TextEncoder().encode(name), 46);
        return entry;
      }),
      "PK",
    ]);
  expect(await isDrive(listed("a/drive.json", "a/lidar/000000.bin"))).toBe(true);
  expect(await isDrive(listed("annotations.json", "images/a.bin.jpg"))).toBe(false);
  expect(await isDrive(listed("samples/a.bin", "v1.0-mini/scene.json"))).toBe(false);
});

it("names a dataset after the folder, the only file, or what is in it", () => {
  const name = (...paths: string[]) => nameOfFiles(found(...paths), "Images", "26 Dec 2026");
  expect(name("night/a.jpg", "night/cam-2/b.jpg")).toBe("night");
  expect(name("harbor.west.jpg")).toBe("harbor.west");
  expect(name("a.jpg", "night/b.jpg")).toBe("Images, 26 Dec 2026");
});

it("packs a PhysioNet record with its signals, and leaves its notes out", async () => {
  const file = (path: string, text: string) => ({ path, file: new File([text], path) });
  const files = [
    file("ecg/100.hea", "100 2 360 650000\n100.dat 212 200 11 1024 995 -22131 0 MLII\n100.dat 212"),
    file("ecg/100.dat", "signals"),
    file("ecg/100.atr", "beats"),
    file("ecg/notes.txt", "What was recorded"),
  ];
  const found = await bundled(files);
  expect(found.map((f) => f.path)).toEqual(["ecg/100.hea", "ecg/notes.txt"]);
  expect([...(await filesIn(found[0]!.file))!.keys()]).toEqual(["100.hea", "100.dat"]);
});

it("packs the segments of a long record together with what they name", async () => {
  const file = (path: string, text: string) => ({ path, file: new File([text], path) });
  const found = await bundled([
    file("icu/night_0001.hea", "night_0001 1 125 9\nnight_0001.dat 80"),
    file("icu/night_0001.dat", "signals"),
    file("icu/night_layout.hea", "night_layout 1 125 0\n~ 0"),
    file("icu/night.hea", "night/3 1 125 18\nnight_layout 0\n~ 9\nnight_0001 9"),
  ]);
  expect(found.map((f) => f.path)).toEqual(["icu/night.hea"]);
  const inside = [...(await filesIn(found[0]!.file))!.keys()];
  expect(inside).toEqual(["night.hea", "night_layout.hea", "night_0001.hea", "night_0001.dat"]);
});

it("packs a folder with the tables of nuScenes, and leaves other files beside it", async () => {
  const files = found("city/v1.0-mini/scene.json", "city/samples/LIDAR_TOP/a.pcd.bin", "b.jpg");
  const [archive, other] = await bundled(files);
  expect([archive!.path, other!.path]).toEqual(["city.zip", "b.jpg"]);
  expect([...(await filesIn(archive!.file))!.keys()]).toEqual([
    "v1.0-mini/scene.json",
    "samples/LIDAR_TOP/a.pcd.bin",
  ]);
});

it("sends Excel files as a whole to be looked at, as far as they are small", async () => {
  const post = vi.spyOn(http, "POST").mockResolvedValue({ data: [] } as never);
  const book = (path: string, size: number) => ({ path, file: new File(["x".repeat(size)], path) });
  const files = [book("a/huge.xlsx", 9e6), book("a/1.xlsx", 1e5), book("a/2.xlsx", 5)];
  await check(files, { org_id: "o" });
  const { body } = post.mock.calls[0]![1] as { body: Schemas["UploadsCheck"] };
  expect(body.files.map((f) => f.start && atob(f.start).length)).toEqual([
    undefined,
    1e5,
    undefined,
  ]);
});

it("tells tables of measurements from other files, and whether they say when", () => {
  const files = found("walk/a.csv", "walk/b.csv", "c.jpg");
  const series = { verdict: "new", modality: "series" } as const;
  const { measured, hasTime, kinds } = sortOut(files, [
    { ...series, has_time: true },
    { ...series, has_time: false },
    { verdict: "new", modality: "image", has_time: true },
  ]);
  expect(measured.map((f) => [f.path, f.modality])).toEqual([
    ["walk/a.csv", "series"],
    ["walk/b.csv", "series"],
  ]);
  expect(hasTime).toBe(false);
  expect(kinds).toEqual({ series: 2, image: 1 });
});
