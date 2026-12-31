/** Tables beside files: which of them say something about these, and which hold an answer for each. */
import { filesIn } from "@/pages/projects/import/pack";
import type { FoundFile } from "@/ui";

const LOOK = 64 * 1024;
const FEW = 20;
const FILE =
  /\.(jpe?g|png|webp|gif|bmp|tiff?|hei[cf]|dcm|nii(\.gz)?|pdf|wav|mp3|flac|m4a|ogg|mp4|mov)$/i;
const TABLE = /\.(csv|tsv|jsonl|ndjson|xlsx?|xlsb|ods|parquet)$/i;
/** The words in the name of a column that holds the class of each row, as the server knows them. */
const CLASS = new Set(
  "label labels class classes classname category categories sentiment emotion emotions intent target genre species breed variety diagnosis disease dx".split(
    " ",
  ),
);
/** Other names of columns that somebody or a model has filled in. */
const ANSWER = /^(answer\.|output:)|^(captions?|rating|grade|severity|verdict|decision)$/i;

type Cells = Map<string, string[]>;

/** Whether a cell calls one of some files by name: with folders, alone, or without its ending. */
function namesOf(paths: string[]): (cell: string) => boolean {
  const names = new Set<string>();
  for (const path of paths) {
    const name = path.replace(/^.*\//, "");
    names.add(name).add(name.replace(/\.\w+$/, ""));
  }
  return (cell) => names.has(cell.replace(/^.*[\\/]/, "").trim());
}

/** The cells of a text between commas, tabs or semicolons, row by row. */
function rowsOf(text: string): string[][] {
  const line = text.slice(0, Math.max(0, text.search(/\r?\n/))) || text;
  const count = (sign: string) => line.split(sign).length;
  const sign = [..."\t;|,"].reduce((a, b) => (count(b) > count(a) ? b : a));
  const rows: string[][] = [[]];
  let cell = "";
  let isQuoted = false;
  for (const letter of text.replaceAll("\r\n", "\n")) {
    if (letter === '"') isQuoted = !isQuoted;
    else if (!isQuoted && (letter === sign || letter === "\n")) {
      rows.at(-1)!.push(cell.trim());
      cell = "";
      if (letter === "\n") rows.push([]);
    } else cell += letter;
  }
  rows.at(-1)!.push(cell.trim());
  return rows.filter((row) => row.some(Boolean));
}

/** What the columns of a table hold at its beginning, or null when only the server can tell. */
async function columnsOf(
  { path, file }: FoundFile,
  isName: (cell: string) => boolean,
): Promise<Cells | null> {
  const cells: Cells = new Map();
  const put = (name: string, cell: string) => {
    if (!cells.has(name)) cells.set(name, []);
    cells.get(name)!.push(cell);
  };
  if (/\.xlsx$/i.test(path)) {
    // Excel keeps every text of its cells once, in the order in which they come, and no numbers.
    const words = await (await (await filesIn(file))?.get("xl/sharedStrings.xml")?.(LOOK))?.text();
    const found = [...(words ?? "").matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((m) => m[1]!);
    const first = found.findIndex(isName);
    if (first < 0) return null;
    for (const name of found.slice(0, first)) cells.set(name, []);
    return cells.set("", found.slice(first));
  }
  if (!/\.(csv|tsv|jsonl|ndjson)$/i.test(path)) return null;
  const start = (await file.slice(0, LOOK).text()).replace(/^\uFEFF/, "");
  // The last line may be cut.
  const text = file.size > LOOK ? start.slice(0, start.lastIndexOf("\n")) : start;
  if (/^\s*[[{]/.test(text)) {
    for (const line of text.split("\n")) {
      try {
        for (const [name, value] of Object.entries(JSON.parse(line)))
          if (typeof value !== "object") put(name, String(value));
      } catch {} // no object of its own, like a line of a longer document
    }
    return cells;
  }
  const [first = [], ...rows] = rowsOf(text);
  const names = first.some(isName) ? null : first;
  for (const row of names ? rows : [first, ...rows])
    for (const [i, cell] of row.entries()) put(names ? (names[i] ?? "") : `${i}`, cell);
  return cells;
}

/** Whether a column has what somebody or a model said about each row. */
function hasAnswers(cells: Cells, naming: string): boolean {
  const others = [...cells].filter(([name]) => name !== naming);
  if (others.some(([name]) => ANSWER.test(name) || CLASS.has(lastWord(name)))) return true;
  const areYesOrNo = (values: string[]) =>
    values.some(Boolean) && values.every((v) => !v || (Number(v) >= -1 && Number(v) <= 1));
  const yesOrNo = others.filter(([, values]) => areYesOrNo(values));
  if (yesOrNo.length > 1 || (yesOrNo.length === 1 && others.length === 1)) return true;
  // Nothing says what stands after a file, as in "cat1.jpg,3".
  const [only, another] = others;
  const values = only?.[1] ?? [];
  return !another && /^\d$/.test(naming) && 2 * new Set(values).size <= values.length;
}

const lastWord = (name: string): string =>
  name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word !== "name" && word !== "id")
    .at(-1) ?? "";

/** What a table is about: these files, something else, or null when only the server can tell. */
async function lookInto(
  table: FoundFile,
  isName: (cell: string) => boolean,
): Promise<{ isAbout: boolean | null; hasAnswers: boolean }> {
  const cells = await columnsOf(table, isName);
  if (!cells) return { isAbout: null, hasAnswers: false };
  const named = [...cells].map(([name, values]) => {
    const found = values.filter(isName);
    // Numbers are everywhere, so one that is a name says little.
    const isSure = found.some((v) => /\D/.test(v)) || 2 * found.length > values.length;
    return [name, isSure ? new Set(found).size : 0] as const;
  });
  const [naming, count] = named.reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0] as const);
  if (count) return { isAbout: true, hasAnswers: hasAnswers(cells, naming) };
  // A long table can begin with files that are not here.
  const isLong = table.file.size > LOOK && [...cells.values()].some((v) => FILE.test(v[0] ?? ""));
  return { isAbout: isLong ? null : false, hasAnswers: false };
}

/**
 * Parts tables that say something about files from others, whose rows are something of their own.
 * `answers` are those of the first with an answer for each file.
 */
export async function partTables<T extends FoundFile>(
  tables: T[],
  files: FoundFile[],
): Promise<{ about: T[]; answers: T[]; others: T[] }> {
  const isName = namesOf(files.map((f) => f.path).filter((path) => !TABLE.test(path)));
  const are = await Promise.all(tables.map((t) => TABLE.test(t.path) && lookInto(t, isName)));
  const isAbout = (i: number) => are[i] !== false && are[i]!.isAbout !== false;
  return {
    about: tables.filter((_, i) => isAbout(i)),
    answers: tables.filter((_, i) => are[i] !== false && are[i]!.hasAnswers),
    others: tables.filter((_, i) => !isAbout(i)),
  };
}

/** Whether a table has an answer for each of the files beside it, also of those in an archive. */
export async function areAnswered(files: FoundFile[]): Promise<boolean> {
  const tables = files.filter((f) => TABLE.test(f.path)).slice(0, FEW);
  if (!tables.length) return false;
  const others = await Promise.all(
    files
      .filter((f) => !TABLE.test(f.path))
      .map(async ({ path, file }) =>
        /\.zip$/i.test(path) ? [...((await filesIn(file))?.keys() ?? [])] : [path],
      ),
  );
  const isName = namesOf(others.flat());
  for (const table of tables) if ((await lookInto(table, isName)).hasAnswers) return true;
  return false;
}
