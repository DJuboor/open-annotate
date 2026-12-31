/** Finds labels among files: beside the pictures that they are about, or in what a tool exports. */
import { plural } from "@/lib/format";
import { filesIn } from "@/pages/projects/import/pack";
import type { FoundFile } from "@/ui";
import { masksAmong, type Picture } from "./masks";
import { areAnswered } from "./tables";

export const PICTURE = /\.(jpe?g|png|webp|gif|avif|bmp|tiff?|hei[cf]|jp2)$/i;
const RECORDING =
  /\.(wav|flac|mp3|ogg|oga|opus|m4a|aac|wma|aiff?|amr|mp4|m4v|mov|mkv|webm|avi|mpe?g)$/i;
/** What YOLO has beside its labels: the names of the classes, and lists of pictures. */
const YOLO_LISTS = /(^|\/)((classes|train|val|valid|test)\.txt|[^/]+\.ya?ml)$/i;
/** Lists of what the numbers and colors in masks mean. */
const MASK_LISTS =
  /(^|\/)((labelmap|label_colors|classes)\.txt|(classes|_classes|class_dict|instances)\.csv|id2label\.json)$/i;
const LOOK = 64 * 1024;
const MOST = 256 * 1024 * 1024;
export const FEW = 20;

const nameOf = (path: string) => path.replace(/^.*\//, "").replace(/\.\w+$/, "");

/** Lines of YOLO: the number of a class, and four or more numbers after it. */
function isYolo(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  return (
    lines.length > 0 && lines.every((line) => /^\s*\d+(\s+-?[\d.]+(e-?\d+)?){4,}\s*$/i.test(line))
  );
}

const isVoc = (text: string) => /<annotation[\s>]/.test(text) && /<(object|size)>/.test(text);

/** Shapes on a map, which QGIS writes under a name of its own. */
const isLayer = (text: string) => /"type"\s*:\s*"Feature(Collection)?"/.test(text);

const isLabelMe = (text: string) =>
  /"shapes"\s*:\s*\[/.test(text) && /"(points|imagePath)"\s*:/.test(text);

/** What the columns of a table with a box in each row are called: one of each group, or all in it. */
const IMAGE = /^(image|key|file|filename|imagename|imagepath|filepath|path|img|imgname|imageid)$/;
const BOX = [
  ["xmin", "ymin", "xmax", "ymax"],
  ["x1", "y1", "x2", "y2"],
  ["left", "top", "right", "bottom"],
  ["xmin", "ymin", "width", "height"],
  ["left", "top", "width", "height"],
  ["x", "y", "width", "height"],
  ["x", "y", "w", "h"],
  ["bbox"],
];

function areOfBoxes(titles: string[]): boolean {
  const names = titles.map((title) => title.toLowerCase().replace(/[^a-z0-9]/g, ""));
  return names.some((n) => IMAGE.test(n)) && BOX.some((box) => box.every((n) => names.includes(n)));
}

/** An Excel file of boxes. Excel has the texts of all cells in one file inside, others in the sheet. */
async function isBook(file: Blob): Promise<boolean> {
  const inside = await filesIn(file);
  for (const name of ["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"]) {
    const text = await (await inside?.get(name)?.(LOOK))?.text();
    const cells = [...(text ?? "").matchAll(/<t[^>]*>([^<]*)<\/t>/g)].slice(0, 30);
    if (areOfBoxes(cells.map((m) => m[1]!))) return true;
  }
  return false;
}

/** A table of boxes, also without names of the columns, as keras-retinanet has it. */
function isBoxes(text: string): boolean {
  const cells = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/, 1)[0]!
    .split(/[,;\t]/)
    .map((cell) => cell.trim().replace(/^"|"$/g, ""));
  if (areOfBoxes(cells)) return true;
  const numbers = cells.slice(1, 5);
  const areData = numbers.every((n) => /^-?\d+(\.\d+)?$/.test(n)) || numbers.every((n) => !n);
  return [6, 8].includes(cells.length) && PICTURE.test(cells[0]!) && areData;
}

/** What load_dataset of Hugging Face reads beside pictures. Other columns only describe them. */
const METADATA: [RegExp, RegExp[]][] = [
  [/(^|\/)metadata\.jsonl$/i, [/"file_name"\s*:/, /"(bbox|labels?)"\s*:/]],
  [/(^|\/)metadata\.csv$/i, [/^[^\n]*\bfile_name\b/, /^[^\n]*\b(objects|labels?)\b/]],
  // The columns of Parquet are named at its end, between bytes that are no letters.
  [/(^|\/)metadata\.parquet$/i, [/\bfile_name\b/, /[^\w ](bbox|labels?)[^\w ]/]],
];

/** Lines of brat about the text beside them: T1, a tab, a name, and where it starts and ends. */
const isBrat = (text: string) =>
  /^T\d+\t\S+ \d+ \d+/m.test(text) &&
  text.split(/\r?\n/).every((line) => !line.trim() || /^([TEAMRN]\d+|[*#]\d*)\t/.test(line));

/** What other programs and services for speech recognition write: one of these, with all of its signs. */
const TRANSCRIPTS: RegExp[][] = [
  [/"systeminfo"\s*:/, /"transcription"\s*:\s*\[/], // whisper.cpp
  [/"text"\s*:/, /"chunks"\s*:\s*\[\s*\{[^{}]*"timestamp"\s*:\s*\[\s*[\d.]+\s*,/], // Hugging Face
  [/"results"\s*:\s*\{/, /"transcripts"\s*:\s*\[\s*\{\s*"transcript"\s*:/], // Amazon Transcribe
  [/"results"\s*:\s*\{/, /"channels"\s*:\s*\[\s*\{[^{}[\]]*"alternatives"\s*:/], // Deepgram
  [
    // AssemblyAI. Texts with places can have words like these, but not how sure somebody heard them.
    /"(utterances|words)"\s*:\s*\[\s*\{(?=[^{}]*"text"\s*:)(?=[^{}]*"start"\s*:\s*\d)(?=[^{}]*"end"\s*:\s*\d)(?=[^{}]*"confidence"\s*:)/,
  ],
];
/** What Whisper, WhisperX and those write about a recording. A silent one has no segments. */
const isTranscript = (text: string) =>
  TRANSCRIPTS.some((signs) => signs.every((sign) => sign.test(text))) ||
  /"segments"\s*:\s*\[\s*\{[^{}]*"start"\s*:\s*[\d.]+\s*,[^{}]*"end"\s*:\s*[\d.]+\s*,[^{}]*"text"\s*:/.test(
    text,
  ) ||
  /"segments"\s*:\s*\[\s*\][^{}]*"language"\s*:/.test(text);

const FILE =
  /^(file ?(name|path)?|path|(begin|in|audio|wav|video) (file ?(name|path)?|path|name|id)|audio|wav|clip|recording|video|youtube id|ytid)$/;
const START = /^(onset|offset|time start|(start|begin)( time)?( s| sec| seconds)?)$/;
const END =
  /^(offset|duration( s| sec| seconds)?|length|time end|(end|stop)( time)?( s| sec| seconds)?)$/;
const SAID = /^(transcript|transcription|sentence|text)$/;

/**
 * Whether a table holds transcripts or moments of these recordings: its columns say so, and so does
 * the name of one of the recordings in it, or that of the table itself, as Raven and BirdNET do it.
 */
function isOfRecordings(path: string, text: string, recordings: Set<string>): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  const isKnown = (cell = "") => recordings.has(nameOf(cell.replaceAll("\\", "/")));
  // LJ Speech has a name and a text on each line, and no names of columns.
  const named = lines.filter((line) => line.includes("|")).map((line) => line.split("|")[0]);
  if (named.length === lines.length && named.some(isKnown)) return true;
  // AudioSet names its columns in the last of several comments.
  const first = Math.max(0, lines.findIndex((line) => !line.startsWith("#")) - 1);
  const columns = (separator: string) => (lines[first] ?? "").split(separator).length;
  const apart = [..."\t;|,"].reduce((a, b) => (columns(b) > columns(a) ? b : a));
  const [header = [], ...rows] = lines
    .slice(first)
    .map((line) => line.split(apart).map((cell) => cell.trim().replace(/^"|"$/g, "")));
  const names = header.map((name) =>
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim(),
  );
  const hasTimes = names.some(
    (a, i) => START.test(a) && names.some((b, j) => i !== j && END.test(b)),
  );
  const file = names.findIndex((name) => FILE.test(name));
  if (file < 0) {
    return hasTimes && isKnown(path.replace(/\.(Table\.\d+\.selections|BirdNET\..+)\.\w+$/i, ".x"));
  }
  return (
    (hasTimes || names.some((name) => SAID.test(name))) && rows.some((row) => isKnown(row[file]))
  );
}

/** What stands at the beginning of files with labels, or of a project of a tool, and nowhere else. */
const PROJECTS: Record<string, RegExp[]> = {
  "Label Studio": [
    /^\uFEFF?\s*\[\s*\{/,
    /"annotations"\s*:\s*\[/,
    /"(completed_by|predictions)"\s*:/,
  ],
  CVAT: [/<annotations>\s*<version>/],
  Prodigy: [/"_input_hash"\s*:/, /"_task_hash"\s*:/],
  Argilla: [/"questions"\s*:\s*\[/, /"fields"\s*:\s*\[/, /"guidelines"\s*:/],
  doccano: [
    /"(text|data)"\s*:/,
    /"(label|entities)"\s*:\s*\[\s*(\[\s*\d+\s*,\s*\d+|\{[^{}]*"start_offset")|"Comments"\s*:\s*\[/,
  ],
  "Words with a tag for each": [
    /"(tokens|words)"\s*:\s*\[\s*"/,
    /"ner_tags"\s*:\s*\[|"(ner|tags|labels)"\s*:\s*\[\s*"(O|[BIESLU]-[^"]+)"/,
  ],
  GLiNER: [/"tokenized_text"\s*:\s*\[\s*"/, /"ner"\s*:\s*\[/],
  "Texts with places": [
    /"(text|sentence|content)"\s*:\s*"/,
    /"(entities|ents|spans|labels)"\s*:\s*\[\s*(\{[^{}]*"start"\s*:\s*"?\d+"?\s*[,}]|\[\s*\d+\s*,\s*\d+\s*,\s*")/,
  ],
  spaCy: [
    /^\uFEFF?\s*(\[\s*(null\s*,\s*)*){1,2}"/,
    /"entities"\s*:\s*\[\s*\[\s*\d+\s*,\s*\d+\s*,\s*"/,
  ],
  "NER Annotator": [
    /"classes"\s*:\s*\[/,
    /"annotations"\s*:\s*\[\s*(null\s*,\s*)*\[\s*"/,
    /"entities"\s*:\s*\[/,
  ],
  "spaCy training": [/"paragraphs"\s*:\s*\[/, /"orth"\s*:/, /"ner"\s*:\s*"/],
  ELAN: [/<ANNOTATION_DOCUMENT[\s>]/],
  OpenAnnotate: [/"format"\s*:\s*"openannotate\//],
  Labelbox: [/"data_row"\s*:\s*\{/, /"row_data"\s*:/, /"media_attributes"\s*:/],
  "SageMaker Ground Truth": [
    /"source(-ref)?"\s*:/,
    /[^"\\]-metadata"\s*:\s*\{/,
    /"type"\s*:\s*"groundtruth\//,
  ],
  VIA: [/"_via_img_metadata"\s*:|"shape_attributes"\s*:|\bregion_shape_attributes\b/],
};
const isProject = (text: string) =>
  isTranscript(text) ||
  Object.values(PROJECTS).some((signs) => signs.every((sign) => sign.test(text)));
export const isLabelStudio = async (file: Blob): Promise<boolean> => {
  const text = await file.slice(0, LOOK).text();
  return PROJECTS["Label Studio"]!.every((sign) => sign.test(text));
};

/** Parquet names its columns at the end, and some of the values in them. */
export async function hasNames(parquet: Blob): Promise<boolean> {
  const end = new TextDecoder("latin1").decode(await parquet.slice(-1_000_000).arrayBuffer());
  const has = (...columns: RegExp[]) => columns.every((c) => c.test(end));
  return (
    has(/\b(tokens|words)\b/, /\bner_tags\b|\b[BI]-[A-Za-z]/) ||
    has(/\btokenized_text\b/, /\bner\b/) ||
    has(/\btext\b/, /\b(entities|ents|spans)\b/, /\bstart\b/, /\bend\b/)
  );
}

/** Images come first in most files of COCO, and annotations or categories last. */
async function isCoco(file: Blob): Promise<boolean> {
  const start = await file.slice(0, LOOK).text();
  if (!/^\uFEFF?\s*\{/.test(start)) return false;
  const text = start + (await file.slice(Math.max(LOOK, file.size - LOOK)).text());
  return (
    /"images"\s*:\s*\[\s*\{(?=[^{}]*"id"\s*:)[^{}]*"file_name"\s*:/.test(text) ||
    (/"images"\s*:\s*\[/.test(text) && /"(annotations"\s*:\s*\[|image_id"\s*:)/.test(text))
  );
}

/** The pictures among files, also those in archives. */
export async function picturesIn(files: FoundFile[]): Promise<Picture[]> {
  const all = await Promise.all(
    files.map(async (from): Promise<Picture[]> => {
      const { path, file } = from;
      if (PICTURE.test(path)) return [{ path, from, open: async () => file }];
      const packed = /\.zip$/i.test(path) ? await filesIn(file) : null;
      return [...(packed ?? [])]
        .filter(([p]) => PICTURE.test(p) && !/(^|\/)(__MACOSX\/|\.)/.test(p))
        .map(([p, open]) => ({ path: p, from, open }));
    }),
  );
  return all.flat();
}

/** Of recordings: transcripts, subtitles and other files called like them, and what names them. */
async function aboutSound(files: FoundFile[], recordings: Set<string>): Promise<FoundFile[]> {
  // Also call-1.wav.json and call-1.en.vtt for call-1.wav.
  const isCalledLike = (path: string) =>
    [path.replace(/^.*\//, ""), nameOf(path), nameOf(nameOf(path))].some((n) => recordings.has(n));
  const some = files
    .filter((f) => /\.(json|eaf|rttm|ctm|csv|tsv|txt)$/i.test(f.path))
    .slice(0, 10 * FEW);
  const are = await Promise.all(
    some.map(async ({ path, file }) => {
      const isJson = /\.json$/i.test(path);
      if (isJson && !isCalledLike(path)) return false;
      // Many have the whole text before the first segment.
      const start = await file.slice(0, isJson ? 4 * LOOK : LOOK).text();
      const text = start.replace(/^\uFEFF/, "");
      if (/\.eaf$/i.test(path)) return PROJECTS.ELAN!.every((sign) => sign.test(text));
      if (isJson) return isTranscript(text);
      const id = /\.rttm$/i.test(path) ? 1 : /\.ctm$/i.test(path) ? 0 : null;
      if (id === null) return isOfRecordings(path, text, recordings);
      return text.split("\n").some((line) => isCalledLike(line.split(/\s+/)[id] ?? ""));
    }),
  );
  const found = some.filter((_, i) => are[i]);
  // Of each kind that was found, the others that are called like a recording too.
  const endings = new Set(found.map((f) => f.path.split(".").at(-1)));
  const more = files.filter(
    (f) =>
      !found.includes(f) &&
      isCalledLike(f.path) &&
      (/\.(srt|vtt|textgrid|rttm|ctm)$/i.test(f.path) ||
        (!some.includes(f) && endings.has(f.path.split(".").at(-1)))),
  );
  return [...found, ...more];
}

/**
 * The files that are certain to hold labels of the pictures, texts or recordings beside them: YOLO,
 * COCO, Pascal VOC, LabelMe, GeoJSON, VIA, brat, transcripts, subtitles, ELAN, masks and tables. It
 * reads a small part of a few files. Other texts and tables stay what people want to label.
 */
export async function labelsAmong(files: FoundFile[]): Promise<FoundFile[]> {
  const pictures = new Set(files.filter((f) => PICTURE.test(f.path)).map((f) => nameOf(f.path)));
  const notes = files.filter((f) => /\.ann$/i.test(f.path));
  const recordings = new Set(
    files.filter((f) => RECORDING.test(f.path)).map((f) => nameOf(f.path)),
  );
  if (recordings.size) {
    const sounds = await aboutSound(files, recordings);
    if (sounds.length) return sounds;
  }
  if (!pictures.size && !notes.length) return [];
  const beside = (ending: RegExp) =>
    files.filter((f) => ending.test(f.path) && pictures.has(nameOf(f.path)));
  /** Whether all of the first files are of a format. Empty ones say nothing. */
  const are = async (some: FoundFile[], check: (text: string) => boolean) => {
    const starts = await Promise.all(
      some
        .filter((f) => f.file.size)
        .slice(0, FEW)
        .map(async ({ file }) => {
          const text = await file.slice(0, LOOK).text();
          return file.size > LOOK ? text.slice(0, text.lastIndexOf("\n")) : text;
        }),
    );
    return starts.length > 0 && starts.every(check);
  };
  const written = new Set(files.filter((f) => /\.txt$/i.test(f.path)).map((f) => nameOf(f.path)));
  const hasTexts = notes.some((f) => written.has(nameOf(f.path)));
  if (hasTexts && (await are(notes, isBrat)))
    return [...notes, ...files.filter((f) => /(^|\/)annotation\.conf$/i.test(f.path))];
  const [texts, xml, own] = [beside(/\.txt$/i), beside(/\.xml$/i), beside(/\.json$/i)];
  const json = files.filter((f) => /\.json$/i.test(f.path)).slice(0, FEW);
  const coco = await Promise.all(json.map((f) => isCoco(f.file)));
  const found = new Set(json.filter((_, i) => coco[i]));
  const layers = files.filter((f) => /\.geojson$/i.test(f.path));
  if (await are(layers, isLayer)) for (const f of layers) found.add(f);
  if (await are(xml, isVoc)) for (const f of xml) found.add(f);
  if (await are(own, isLabelMe)) for (const f of own) found.add(f);
  for (const f of files.filter((f) => /\.(json|[ct]sv)$/i.test(f.path)).slice(0, FEW)) {
    const text = await f.file.slice(0, LOOK).text();
    if (PROJECTS.VIA!.every((sign) => sign.test(text)) || (/sv$/i.test(f.path) && isBoxes(text)))
      found.add(f);
  }
  for (const f of files.filter((f) => /\.xlsx$/i.test(f.path)).slice(0, FEW))
    if (await isBook(f.file)) found.add(f);
  for (const [ending, signs] of METADATA)
    for (const f of files.filter((f) => ending.test(f.path)).slice(0, FEW)) {
      const isParquet = /\.parquet$/i.test(f.path);
      const text = await (isParquet ? f.file.slice(-LOOK) : f.file.slice(0, LOOK)).text();
      if (signs.every((sign) => sign.test(text))) found.add(f);
    }
  if (await are(texts, isYolo))
    for (const f of [...texts, ...files.filter((f) => YOLO_LISTS.test(f.path))]) found.add(f);
  const masks = await masksAmong(await picturesIn(files.filter((f) => PICTURE.test(f.path))));
  if (masks.length)
    for (const f of [...masks.map((m) => m.from), ...files.filter((f) => MASK_LISTS.test(f.path))])
      found.add(f);
  return [...found];
}

/** What an archive holds: pictures and the texts of brat by name only, and how the files begin that can be labels. */
async function inside(archive: Blob): Promise<FoundFile[]> {
  const packed = [...((await filesIn(archive)) ?? [])].filter(([p]) => !p.startsWith("__MACOSX/"));
  const pictures = packed.filter(([path]) => PICTURE.test(path)).map(([path]) => path);
  const names = new Set(pictures.map(nameOf));
  const texts = packed.filter(([path]) => /\.txt$/i.test(path) && names.has(nameOf(path)));
  const recordings = packed.filter(([path]) => RECORDING.test(path)).map(([path]) => path);
  const endings = [
    /\.xml$/i,
    /\.json$/i,
    /\.(jsonl|ndjson|manifest)$/i,
    /\.geojson$/i,
    /\.ann$/i,
    /\.eaf$/i,
    /\.(srt|vtt|textgrid)$/i,
    /\.(rttm|ctm)$/i,
    recordings.length ? /\.(csv|tsv|txt)$/i : /\.[ct]sv$/i,
  ];
  const others = endings.map((e) => packed.filter(([p]) => e.test(p)));
  const written = packed
    .map(([path]) => path)
    .filter((p) => /\.txt$/i.test(p) && !recordings.length && !names.has(nameOf(p)));
  // These tell what they are at their end, so they have to be unpacked as a whole.
  const books = packed.filter(([path]) => /\.xlsx$/i.test(path)).slice(0, FEW);
  const parquet = packed.filter(([path]) => /\.parquet$/i.test(path)).slice(0, 1);
  const whole = archive.size < MOST ? [...books, ...parquet] : [];
  const read = [texts, ...others].flatMap((some) => some.slice(0, 3 * FEW)); // YOLO has empty ones
  return [
    ...[...pictures, ...recordings, ...written].map((path) => ({ path, file: new File([], path) })),
    ...(await Promise.all(
      read.map(async ([path, open]) => ({
        path,
        file: new File([await open((recordings.length ? 4 : 2) * LOOK)], path),
      })),
    )),
    ...(await Promise.all(
      whole.map(async ([path, open]) => ({ path, file: new File([await open()], path) })),
    )),
  ];
}

/** Whether these files came out of another tool: a project of it, or an archive with labels. */
export async function areExported(files: FoundFile[]): Promise<boolean> {
  const archives = files.filter((f) => /\.zip$/i.test(f.path));
  // Photos and their masks are often in an archive each.
  if (archives.length && (await masksAmong(await picturesIn(files))).length) return true;
  // However many pictures stand before them.
  const written = files.filter((f) =>
    /\.(zip|jsonl?|ndjson|manifest|xml|eaf|csv|parquet)$/i.test(f.path),
  );
  for (const { path, file } of written.slice(0, FEW)) {
    if (/\.zip$/i.test(path)) {
      const found = await inside(file);
      if ((await labelsAmong(found)).length || (await areExported(found))) return true;
      if (await areAnswered(found)) return true;
    } else if (/\.parquet$/i.test(path)) {
      if (await hasNames(file)) return true;
    } else if (isProject(await file.slice(0, 4 * LOOK).text()) || (await isCoco(file))) return true;
  }
  return false;
}

/** Why they do not go into a dataset, in words. */
export const withLabels = (labels: FoundFile[]): string =>
  `${plural(labels.length, "file with labels is", "files with labels are")} left out, because a dataset has no labels`;
