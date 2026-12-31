import { afterEach, expect, it, vi } from "vitest";
import { filesIn, pack } from "@/pages/projects/import/pack";
import type { FoundFile } from "@/ui";
import { type Archives, asOne, onlyPacked, opened } from "./archives";
import { check, sortOut } from "./check";

const file = (path: string, text = "x"): FoundFile => ({ path, file: new File([text], path) });
const zip = async (path: string, ...files: FoundFile[]): Promise<FoundFile> => ({
  path,
  file: new File([await pack(files)], path),
});
const pathsOf = (files: { path: string }[]) => files.map((f) => f.path);
const PLACE = { org_id: "o" };

/** A server that judges files by their endings, as the real one does. */
function judge() {
  vi.stubGlobal("fetch", async (request: Request) => {
    const { files }: { files: { name: string }[] } = await request.json();
    const verdicts = files.map(({ name }) => {
      const modality = /jpg$/.test(name) ? "image" : /(txt|md)$/.test(name) ? "text" : null;
      return { verdict: modality ? "new" : "unsupported", modality };
    });
    return Response.json(verdicts);
  });
  URL.createObjectURL = () => "blob:";
}
afterEach(() => vi.unstubAllGlobals());

const packedIn = async (files: FoundFile[]) => {
  judge();
  return onlyPacked(sortOut(files, await check(files, PLACE)), PLACE);
};

it("reads several tables as one, also beside a note, but none between other files", async () => {
  const tables = [file("reviews/train.csv"), file("reviews/test.csv")];
  const found = (await packedIn([...tables, file("reviews/README.md")])) as { table: FoundFile };
  expect(found.table).toMatchObject({ path: "reviews.zip", title: "train.csv and test.csv" });
  expect([...(await filesIn(found.table.file))!.keys()]).toEqual(pathsOf(tables));
  expect(await packedIn([tables[0]!])).toEqual({ table: tables[0] });
  expect(await packedIn([...tables, file("1.jpg")])).toBeNull();
  const parts = Array.from({ length: 12 }, (_, i) => file(`part-${i}.parquet`));
  expect((await asOne(parts)).title).toBe(
    "part-0.parquet, part-1.parquet, part-2.parquet and 9 more",
  );
});

/** Given a download in two parts, and a table about the photos in them. */
it("takes all archives that are dropped together, with the names the server gives", async () => {
  const one = await zip("day-1.zip", file("day-1/1.jpg", "first"), file("day-1/.hidden"));
  const two = await zip("day-2.zip", file("2.jpg"), file("notes.txt"), file("a.exe"));
  const table = file("photos.csv", "file,site\n1.jpg,Oslo\n2.jpg,Rome\n");
  const found = (await packedIn([one, two, table])) as Archives;
  expect(found.archives.map((a) => [a.path, a.holds])).toEqual([
    ["day-1.zip", 1],
    ["day-2.zip", 3],
  ]);
  expect(found.kinds).toEqual({ image: 2, text: 1 });
  expect(pathsOf(found.about)).toEqual(["photos.csv"]);
  expect(pathsOf(found.looks)).toEqual(["day-1/1.jpg", "day-2/2.jpg"]);
  expect(await found.looks[0]!.file.text()).toBe("first");
  expect(found.left.join()).toMatch(/1 file is left out.*\.exe/);
});

it("opens archives of archives, and those of a table each", async () => {
  const photos = await zip("train.zip", file("1.jpg"));
  const both = await zip("cats.zip", photos, file("train.csv", "id\n1"));
  expect(pathsOf(await opened([both]))).toEqual(["cats/train.zip", "cats/train.csv"]);
  const table = await zip("train.csv.zip", file("train.csv", "id\n1"));
  const [alone, ...others] = await opened([table, photos]);
  expect([alone!.path, await alone!.file.text(), others]).toEqual(["train.csv", "id\n1", [photos]]);
  // One with tables only is read as a whole by the server.
  expect(await opened([table])).toEqual([table]);
});
