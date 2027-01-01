/**
 * Tables and archives that are dropped together. The server reads one of them at a time, so several
 * tables become one archive here, and archives go one after the other into the same dataset.
 */
import { date, listed } from "@/lib/format";
import { filesIn, pack } from "@/pages/projects/import/pack";
import type { FoundFile } from "@/ui";
import { EDF } from "../Patient";
import type { Outgoing } from "../uploads";
import {
  check,
  isNote,
  leftOut,
  nameOfFiles,
  type Place,
  type Sorted,
  sortOut,
  TABLE,
  tablesIn,
  withoutNotes,
} from "./check";
import { PICTURE } from "./labels";
import { partTables } from "./tables";

const LOOKS = 8;
const NAMED = 3;

const isArchive = ({ path }: { path: string }) => /\.zip$/i.test(path);
const nameOf = (path: string) => path.replace(/^.*\//, "");

/** What is in an archive, under the names that the server gives its items. */
async function inside({ path, file }: FoundFile) {
  const folder = `${nameOf(path).replace(/\.zip$/i, "")}/`;
  return [...((await filesIn(file)) ?? [])]
    .filter(([name]) => !name.endsWith("/") && !/(^|\/)(__MACOSX\/|\.)/.test(name))
    .map(([name, read]) => ({ path: name.startsWith(folder) ? name : folder + name, read }));
}

const MOST = 4e9; // bytes that fit into a ZIP archive

/**
 * The folder of a dataset of LeRobot as one archive, because its tables and videos mean something
 * only together. Returns null for other files.
 */
async function asRobots(files: FoundFile[]): Promise<FoundFile | null> {
  const info = files.find((f) => /(^|\/)meta\/info\.json$/.test(f.path));
  if (!info || !/"codebase_version"/.test(await info.file.text())) return null;
  const folder = info.path.slice(0, -"meta/info.json".length);
  const own = files.filter((f) => f.path.startsWith(folder) && !/\/\./.test(`/${f.path}`));
  const name = nameOf(folder.slice(0, -1)) || "episodes";
  if (own.reduce((sum, f) => sum + f.file.size, 0) > MOST)
    throw new Error(
      `${name} has more than 4 GB. Add it with the command line: openannotate upload ${name} --to NAME`,
    );
  const parts = own.map((f) => ({ ...f, path: f.path.slice(folder.length) }));
  return { path: `${name}.zip`, file: new File([await pack(parts)], `${name}.zip`) };
}

/**
 * Opens archives that hold nothing but tables or more archives, as Kaggle packs them. One with
 * tables only stays closed when it is alone, because the server reads these together.
 */
export async function opened(files: FoundFile[]): Promise<FoundFile[]> {
  const robots = await asRobots(files);
  if (robots) return [robots];
  const all = await Promise.all(
    files.map(async (one) => {
      const packed = isArchive(one) ? await inside(one) : [];
      const things = packed.filter((f) => !isNote(f));
      const isLikeFolder =
        things.length > 0 &&
        things.every((f) => TABLE.test(f.path)) &&
        (files.length > 1 || things.some(isArchive));
      if (!isLikeFolder) return [one];
      return Promise.all(
        things.map(async ({ path, read }) => {
          const name = things.length > 1 ? path : nameOf(path);
          return { path: name, file: new File([await read()], nameOf(path)) };
        }),
      );
    }),
  );
  return all.flat();
}

/** Several tables in one archive, which the server reads as if they were one table. */
export async function asOne(tables: FoundFile[]): Promise<FoundFile> {
  if (tables.length === 1) return tables[0]!;
  const names = tables.map((t) => nameOf(t.path));
  const more = names.length - NAMED;
  const title = listed(more > 0 ? [...names.slice(0, NAMED), `${more} more`] : names);
  const path = `${nameOfFiles(tables, "Tables", date(new Date()))}.zip`;
  return { path, title, file: new File([await pack(tables)], path) };
}

export interface Archives {
  archives: Outgoing[];
  /** What is in them, by the names of the files. */
  kinds: Sorted["kinds"];
  hasEdf: boolean;
  left: string[];
  /** The first pictures in them. */
  looks: FoundFile[];
  /** Tables beside them, as partTables tells them apart. */
  about: FoundFile[];
  answers: FoundFile[];
  others: FoundFile[];
}

/**
 * What to do when everything to label is in tables or archives: look at one of them, which can be
 * several tables together, or take all archives. Returns null when there are other files.
 */
export async function onlyPacked(
  sorted: Sorted,
  place: Place,
): Promise<{ table: FoundFile } | Archives | null> {
  const all = tablesIn(sorted);
  if (!all.length || withoutNotes(sorted).length) return null;
  const tables = all.filter((f) => !isArchive(f));
  if (all.length === 1 || tables.length === all.length) return { table: await asOne(all) };
  const archives: Outgoing[] = [];
  const names: FoundFile[] = [];
  const looks: FoundFile[] = [];
  for (const archive of all.filter(isArchive)) {
    const files = await inside(archive);
    archives.push({ ...archive, holds: files.length });
    names.push(...files.map(({ path }) => ({ path, file: new File([], path) })));
    for (const { path, read } of files.filter((f) => PICTURE.test(f.path)).slice(0, LOOKS))
      if (looks.length < LOOKS) looks.push({ path, file: new File([await read()], path) });
  }
  const found = sortOut(names, await check(names, place));
  const parts = await partTables(tables, names);
  const hasEdf = names.some((f) => EDF.test(f.path));
  return { archives, kinds: found.kinds, hasEdf, left: leftOut(found), looks, ...parts };
}
