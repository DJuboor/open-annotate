/** Tells exports apart that were dropped together, because each of them becomes a project. */
import { areExported, FEW, isLabelStudio, PICTURE } from "@/pages/datasets/add/labels";
import type { FoundFile } from "@/ui";
import { filesIn } from "./pack";

export interface Export {
  file: FoundFile;
  /** Null when only the server can count them. */
  items: number | null;
  /** When somebody last changed something in it, as far as the file says. */
  at: string | null;
  /** What the controls of its labeling configuration are called, in files of Label Studio. */
  controls: Set<string> | null;
}
interface Task {
  updated_at?: string;
  annotations?: { result?: { from_name?: string }[] }[];
}

async function ofLabelStudio(file: FoundFile): Promise<Export> {
  const tasks: Task[] = JSON.parse(await file.file.text());
  const results = tasks.flatMap((t) => (t.annotations ?? []).flatMap((a) => a.result ?? []));
  return {
    file,
    items: tasks.length,
    at: tasks.reduce<string | null>(
      (last, { updated_at: at }) => (at && at > (last ?? "") ? at : last),
      null,
    ),
    controls: new Set(results.flatMap((r) => r.from_name ?? [])),
  };
}

const picturesIn = async (archive: Blob): Promise<number> =>
  [...((await filesIn(archive)) ?? new Map()).keys()].filter((path) => PICTURE.test(path)).length;

/** The exports of projects among some files, the newest first: of Label Studio, and archives. */
export async function exportsAmong(files: FoundFile[]): Promise<Export[]> {
  const only = async (ending: RegExp, check: (f: FoundFile) => Promise<boolean>) => {
    const some = files.filter((f) => ending.test(f.path)).slice(0, FEW);
    const are = await Promise.all(some.map(check));
    return some.filter((_, i) => are[i]);
  };
  const own = await only(/\.json$/i, (f) => isLabelStudio(f.file));
  const archives = await only(/\.zip$/i, (f) => areExported([f]));
  if (own.length + archives.length < 2) return [];
  const found = await Promise.all([
    ...own.map(ofLabelStudio),
    ...archives.map(async (file) => {
      const items = (await picturesIn(file.file)) || null;
      return { file, items, at: null, controls: null };
    }),
  ]);
  return found.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}

/** The files that belong to one of several exports: not the others, nor what only those speak of. */
export async function filesOf(
  one: Export,
  all: Export[],
  files: FoundFile[],
): Promise<FoundFile[]> {
  if (!one.controls && one.items) return [one.file]; // it has its pictures
  const others = new Set(all.filter((e) => e !== one).map((e) => e.file));
  const pictures = files.filter((f) => PICTURE.test(f.path));
  const speaksOfThem = async (e: Export) => {
    const text = e.controls ? await e.file.file.text() : "";
    return pictures.some((f) => text.includes(f.path.split("/").at(-1)!));
  };
  const areElsewhere =
    !(await speaksOfThem(one)) && (await Promise.all(all.map(speaksOfThem))).includes(true);
  const fits = await Promise.all(
    files.map(async (f) => {
      if (others.has(f) || (areElsewhere && PICTURE.test(f.path))) return false;
      const text = /\.(xml|txt)$/i.test(f.path) ? await f.file.text() : "";
      if (!/^\uFEFF?\s*(<\?xml[^>]*>|<!--.*?-->|\s)*<view[\s>]/is.test(text)) return true;
      const names = new Set([...text.matchAll(/\bname\s*=\s*["']([^"']*)/g)].map((m) => m[1]!));
      return !!one.controls && [...one.controls].every((name) => names.has(name));
    }),
  );
  return files.filter((_, i) => fits[i]);
}
