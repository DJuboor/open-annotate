/** Which format to suggest for a project, who reads it, and how to open it from Python. */
import type { Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import type { Project } from "@/shell/project";
import type { Modality } from "@/ui";
import { groupsOf } from "../together";
import { items } from "../workflow";

export type Format = Schemas["FormatOut"];
export type Options = Schemas["ExportOptions"];
type ObjectClass = Schemas["ObjectClass"];

/** What people open an export with. Where this says nothing, the server's description does. */
const READERS: Record<string, string> = {
  openannotate:
    "Everything about every label. The one to keep, and to move to another installation.",
  coco: "Detectron2, MMDetection, torchvision, pycocotools and most other vision libraries.",
  yolo: "Ultralytics and other YOLO trainers.",
  voc: "Tools that expect one XML file per image. Boxes only.",
  masks:
    "Semantic and instance segmentation: a PNG with the class of every pixel, and one with the object.",
  imagefolder: 'Hugging Face datasets, with load_dataset("imagefolder").',
  class_folders:
    "torchvision, Keras, fastai, timm, scikit-learn and YOLO classification: the files in a folder for each answer.",
  csv: "pandas and spreadsheets, a row for every box.",
  mot: "Trackers and their evaluation, such as TrackEval.",
  nifti:
    "nnU-Net, MONAI, TotalSegmentator, ITK-SNAP and 3D Slicer: a mask with the class of every voxel.",
  measurements:
    "Excel, R and pandas: a row for each label and reader with its diameters, area, volume and the values inside, and how far readers agree.",
  dicom_seg: "3D Slicer, OHIF, archives and the other systems of a hospital.",
  nuscenes:
    "nuscenes-devkit, MMDetection3D and OpenPCDet: drives with the tracks of their cuboids.",
  openlabel: "Tools for ASAM OpenLABEL 1.0.0, a JSON file for each drive.",
  kitti: "Detectors that take KITTI labels: cuboids in point clouds, boxes in images.",
  geojson:
    "QGIS, QuPath and geopandas: outlines at their place on the earth, or in pixels of a slide.",
  cvat: "CVAT, to go on labeling there.",
  labelme: "LabelMe, a JSON file for each image.",
  label_studio: "Label Studio, to go on there. Its labeling configuration comes along.",
  doccano: "doccano, to go on labeling there.",
  prodigy: "Prodigy, to go on labeling there.",
  html_tables:
    "Browsers, pandas and language models: each table as HTML and as CSV, and all of them with the boxes of their cells as JSON Lines.",
  pubtables:
    "Detectors of tables, such as Table Transformer: COCO with the rows, columns, headers and merged cells of each table, as in PubTables-1M.",
  classification:
    "Excel and other spreadsheets: a row for every item with its answers and the texts of its labels, and a row for each of them. For pandas, the answers as CSV and JSON Lines, and how many people gave each one.",
  ner_jsonl: "Your own scripts: each text with the start, end and label of its entities.",
  conll: "Taggers that read a word and its tag per line.",
  spacy: "spaCy, after spacy convert.",
  rttm: "pyannote, NeMo and other tools for speaker diarization.",
  sound_events: "Tools that detect sounds, such as sed_eval and the baselines of DCASE.",
  events:
    "pandas and spreadsheets: a row for each event, with its start and end in the time of your files.",
  parts:
    "pandas and programs for sleep: the stage of every part, and the events with their onset and duration.",
  edf: "EDFbrowser, MNE and other programs for EDF+: the labels as annotations, without the signal.",
  rows: "scikit-learn, PyTorch and your own scripts: the label of every row of your files.",
  lerobot:
    "LeRobot, to train a policy: its own files again, with the subtask of every moment and which episodes succeeded.",
  wfdb: "The WFDB package and everything else that reads PhysioNet: an .atr file for each record.",
  textgrid: "Praat: a tier for each class and each of its texts, and point tiers for moments.",
  elan: "ELAN, with the tiers that the files had, or one for each class.",
  webvtt: "Video players on the web.",
  srt: "Video players and editors.",
  ctm: "Tools that score speech recognition by the time of each word, such as NIST's SCTK.",
  whisper: "Your own scripts: a JSON for each recording, with words, their times and who speaks.",
  nemo: "NeMo, to train speech recognition.",
  document_markdown:
    "Language models, search and every editor: one text for each document, with its headings, lists, tables and formulas in the order of reading.",
  document_html: "Browsers, and what turns HTML into something else: a page for each document.",
  document_json:
    "Your own scripts: each block with its box, text and place in the order, and the links between them.",
  trl_preference: "DPOTrainer and RewardTrainer of TRL: prompt, chosen and rejected.",
  trl_kto: "KTOTrainer of TRL: prompt, completion, and whether it is good.",
  trl_sft:
    "SFTTrainer of TRL: responses that people accepted or rewrote, and conversations as they went on.",
  trl_process:
    "PRMTrainer, which TRL has up to version 1.13: the steps of an answer, and which are right.",
  rubric: "Your own graders: each response with its criteria, weights, answers and scores.",
  healthbench:
    "The public code of HealthBench: prompts with their criteria, and each response with what it meets and its score.",
  rubrics_as_rewards:
    "Training with rubrics as rewards: a question, a reference answer and a rubric with weights.",
  verl: "verl and TRL, to train with rewards: each prompt with its rubric, and the responses that people graded.",
};
export const readBy = (format: Format): string => READERS[format.id] ?? format.description;

/** Common training formats first, then ours, then formats of other tools. */
const ORDER = [
  "trl_preference",
  "rubric",
  "healthbench",
  "verl",
  "rubrics_as_rewards",
  "trl_kto",
  "trl_process",
  "trl_sft",
  "nifti",
  "dicom_seg",
  "measurements",
  "html_tables",
  "pubtables",
  "coco",
  "yolo",
  "geojson",
  "document_markdown",
  "spacy",
  "mot",
  "lerobot",
  "parts",
  "events",
  "rows",
  "activitynet",
  "wfdb",
  "edf",
  "nuscenes",
  "kitti",
  "openlabel",
  "sound_events",
  "rttm",
  "nemo",
  "class_folders",
  "imagefolder",
  "openannotate",
  "ner_jsonl",
  "classification",
];
const GRADED = ["rubric", "healthbench", "verl", "rubrics_as_rewards"];
const TEXTS = ["spacy", "conll", "doccano", "prodigy", "ner_jsonl"];
const placeOf = (id: string) => (ORDER.indexOf(id) + 1 || ORDER.length + 1) - 1;

/** Whether somebody cuts what a robot did into subtasks. */
const isAboutRobots = ({ modality, label_schema: { classes = [] } }: Project): boolean =>
  modality === "series" && classes.some((c) => /subtask/i.test(`${c.id} ${c.name}`));

/** How much of what this project labels has a place in a format. */
export function fitOf(format: Format, project: Project): "all" | "some" | "none" {
  if (format.lossless) return "all";
  const { classes = [], questions = [], relations = [] } = project.label_schema;
  const { talk } = project.workflow;
  const asks = (scopes: string[], types: string[]) =>
    questions.some((q) => scopes.includes(q.scope ?? "item") && types.includes(q.type));
  const rewrites = questions.some((q) => q.rewrites);
  const judges = asks(["criterion"], ["boolean"]);
  const writes = asks(["item"], ["rubric"]);
  const only = (fits: boolean) => (fits ? "all" : "none");
  switch (format.id) {
    case "lerobot": // only what came from there can go back
      return only(isAboutRobots(project));
    case "trl_preference":
      return only(
        !!talk?.rewrite ||
          rewrites ||
          asks(["item"], ["preference", "ranking"]) ||
          asks(["response"], ["rating"]),
      );
    case "trl_kto":
      return only(asks(["response"], ["boolean", "rating"]));
    case "trl_process":
      return only(asks(["message"], ["boolean", "rating"]));
    case "trl_sft":
      if (talk) return "all";
      return rewrites || asks(["message", "response"], ["boolean", "rating"]) ? "some" : "none";
    case "healthbench":
    case "verl":
      if (!judges && !writes) return "none";
      return questions.length === 1 ? "all" : "some";
    case "rubrics_as_rewards": // it has no place for how responses were judged
      return writes ? only(questions.length === 1) : judges ? "some" : "none";
    case "rubric":
      if (!asks(["response", "criterion"], ["boolean", "rating", "number", "select"]))
        return "none";
      if (judges) return "all";
      return questions.some((q) => q.weight != null) ? "all" : "some";
    case "class_folders": // a file is in one folder, so they say one answer
      if (!asks(["item"], ["select", "boolean", "rating"])) return "none";
      return questions.length === 1 && !classes.length ? "all" : "some";
  }
  // A box says nothing in a table without words: only what people wrote into it does.
  const isTable = format.id === "classification";
  const marked = classes.filter((c) => c.kinds.length);
  const written = isTable ? marked.filter(hasWords) : marked;
  const used = new Set<string>(written.flatMap((c) => c.kinds));
  if (questions.length) used.add("answer");
  if (relations.length) used.add("relation");
  // In a chat, tools for texts see each message alone, without what it answers.
  const isPart = project.modality === "chat" && TEXTS.includes(format.id);
  const held = [...used].filter((kind) => (format.kinds as string[]).includes(kind)).length;
  const isWhole = held === used.size && written.length === marked.length && !isPart;
  return held === 0 ? "none" : isWhole ? "all" : "some";
}

/** Whether labels of a class are words, tables or times, or have a field for text. */
const hasWords = ({ kinds, attributes = [] }: ObjectClass): boolean =>
  kinds.some((k) => k === "span" || k === "segment" || k === "table") ||
  attributes.some((a) => a.type === "text");

/** Whether a format takes what a project labels: a single X-ray also goes where pictures go. */
export const isFor = (format: Format, project: Project): boolean =>
  format.modalities.some((m) => project.format_modalities.includes(m)) &&
  (format.holds_turns || !project.workflow.talk);

/**
 * Whether the answers are what a project is made for. In texts and recordings, what is marked can
 * be there only to show why somebody answered so: there are as many questions to answer then.
 */
function isAsking({ label_schema: { classes = [], questions = [] } }: Project): boolean {
  const marked = classes.filter((c) => c.kinds.length);
  if (!marked.length) return questions.length > 0;
  const isDrawn = marked.some((c) => c.kinds.some((k) => k !== "span" && k !== "segment"));
  return !isDrawn && questions.filter((q) => q.required).length >= marked.length;
}

/** How early a format comes, the smaller the earlier. The first number that differs decides. */
function placesOf(format: Format, project: Project): number[] {
  const { classes = [], questions = [], relations = [] } = project.label_schema;
  if (isAsking(project)) {
    const missing = ["all", "some", "none"].indexOf(fitOf(format, project));
    const compares = [...GRADED, "trl_preference"].includes(format.id) && !missing;
    // Only questions about the steps of a solution end at the first mistake.
    const checks = format.id === "trl_process" && questions.some((q) => q.stop_after?.length);
    const lead = compares || checks ? 0 : format.id === "classification" ? 1 : 2;
    return [lead, missing, placeOf(format.id)];
  }
  // What is drawn decides, whatever questions there are too.
  const marked = classes.filter((c) => c.kinds.length);
  const kinds = new Set<string>(marked.flatMap((c) => c.kinds));
  const holds = (kind: string) => (format.kinds as string[]).includes(kind);
  const held = marked.filter((c) => c.kinds.some(holds));
  const isWhole = !(project.modality === "chat" && TEXTS.includes(format.id));
  const isUseful = purposeOf(format) !== ELSEWHERE && isWhole && held.length >= marked.length / 2;
  const isScan = ["nifti", "dicom_seg"].includes(format.id);
  const isForPictures = project.format_modalities.includes("image") && [...kinds].join() === "bbox";
  const isSpeech = marked.some((c) =>
    /speaker|transcri|what is said/i.test(`${c.id} ${c.name} ${c.description ?? ""}`),
  );
  // Diameters are measured to be compared, and a mask of them is of no use.
  const isMeasured = format.id === "measurements" && marked.length > 0 && !kinds.has("polygon");
  if (isMeasured && [...kinds].some((k) => k === "keypoints" || k === "polyline"))
    return [0, 0, 0, 0, -1];
  return [
    format.lossless || format.id === "classification" ? 1 : isUseful ? 0 : 2,
    // Links between names are half of what people do in a text, and only a detail elsewhere.
    Number(project.modality === "text" && relations.length > 0 && !holds("relation")),
    Number(isScan && isForPictures),
    Number(format.id !== "nemo" && isSpeech),
    placeOf(format.id),
  ];
}

/** The formats of a project, the best one first, and those that would leave everything out. */
export function rank(formats: Format[], project: Project) {
  const usable = formats
    .filter((f) => f.can_export && isFor(f, project))
    .map((format) => ({
      format,
      fit: fitOf(format, project),
      places: placesOf(format, project),
    }))
    .sort((a, b) => {
      const at = a.places.findIndex((place, i) => place !== b.places[i]);
      return at < 0 ? 0 : a.places[at]! - b.places[at]!;
    });
  return {
    fitting: usable.filter((f) => f.fit !== "none"),
    empty: usable.filter((f) => f.fit === "none").map((f) => f.format),
  };
}

/** What people want to do with labels. Every format is for one of these. */
const PURPOSES: { name: string; formats: string[] }[] = [
  {
    name: "Tune a language model",
    formats: ["trl_preference", "trl_kto", "trl_process", "trl_sft"],
  },
  { name: "Grade answers", formats: ["rubric", "healthbench"] },
  { name: "Train with rubrics", formats: ["verl", "rubrics_as_rewards"] },
  { name: "Train a detector", formats: ["coco", "yolo", "nuscenes", "kitti", "voc", "csv"] },
  { name: "Get the tables", formats: ["html_tables"] },
  { name: "Train a model that reads tables", formats: ["pubtables"] },
  { name: "Segment scans", formats: ["nifti"] },
  { name: "Send back to the hospital", formats: ["dicom_seg"] },
  { name: "Outline every pixel", formats: ["masks", "coco_panoptic"] },
  { name: "Open on a map or a slide", formats: ["geojson"] },
  { name: "Follow objects", formats: ["mot", "davis"] },
  { name: "Teach a robot", formats: ["lerobot"] },
  {
    name: "Find what happens when",
    formats: ["events", "parts", "rows", "activitynet", "wfdb", "edf"],
  },
  { name: "Get sizes and values as a table", formats: ["measurements"] },
  { name: "Get the answers as a table", formats: ["classification"] },
  { name: "Train a classifier", formats: ["class_folders", "imagefolder"] },
  {
    name: "Read or search the text",
    formats: ["document_markdown", "document_html", "document_json"],
  },
  { name: "Find names in text", formats: ["spacy", "conll", "ner_jsonl"] },
  { name: "Recognize speech", formats: ["nemo", "whisper", "ctm"] },
  { name: "Describe a language", formats: ["elan", "textgrid"] },
  { name: "Tell speakers apart", formats: ["rttm"] },
  { name: "Detect sounds", formats: ["sound_events"] },
  { name: "Show subtitles", formats: ["webvtt", "srt"] },
  { name: "Keep everything", formats: ["openannotate"] },
];
/** What trains with these reads the labels and the files from one folder. */
const BESIDE = [
  "coco",
  "pubtables",
  "yolo",
  "nuscenes",
  "kitti",
  "voc",
  "masks",
  "coco_panoptic",
  "class_folders",
  "imagefolder",
  "mot",
  "davis",
  "nifti",
  "nemo",
  "sound_events",
];
export const needsFiles = (format: Format): boolean => BESIDE.includes(format.id);

const ELSEWHERE = "Go on in another tool";
const purposeOf = (format: Format) =>
  PURPOSES.find((p) => p.formats.includes(format.id))?.name ?? ELSEWHERE;

/** Formats by what they are for. The purpose of the best format comes first, other tools last. */
export function byPurpose(fitting: ReturnType<typeof rank>["fitting"]) {
  const groups = new Map<string, typeof fitting>();
  for (const f of fitting) {
    const name = purposeOf(f.format);
    groups.set(name, [...(groups.get(name) ?? []), f]);
  }
  return [...groups]
    .map(([name, formats]) => ({ name, formats }))
    .sort((a, b) => Number(a.name === ELSEWHERE) - Number(b.name === ELSEWHERE));
}

const MARKS: Record<string, [string, string]> = {
  bbox: ["box", "boxes"],
  polygon: ["outline", "outlines"],
  mask: ["mask", "masks"],
  polyline: ["line", "lines"],
  keypoints: ["skeleton", "skeletons"],
  table: ["table", "tables"],
  cuboid: ["3D box", "3D boxes"],
  span: ["marked text", "marked texts"],
  segment: ["segment", "segments"],
};

/** 82 labels of which 25 are answers → 57 boxes, 25 answers. Nobody takes one for the other. */
export function labelsInWords(
  labels: number,
  answers: number,
  { classes = [], relations = [] }: Project["label_schema"],
): string {
  const kinds = [...new Set(classes.flatMap((c) => c.kinds))];
  const isOne = kinds.length === 1 && !relations.length;
  const [one, many] = (isOne && MARKS[kinds[0]!]) || ["mark", "marks"];
  const marks = labels - answers;
  return [
    (marks || (kinds.length && !answers)) && plural(marks, one, many),
    (answers || !kinds.length) && plural(answers, "answer"),
  ]
    .filter(Boolean)
    .join(", ");
}

/** Moves the border after part `at` to a place between 0 and 100. Its neighbors keep the rest. */
export function moveBorder(shares: number[], at: number, to: number): number[] {
  const before = shares.slice(0, at).reduce((a, b) => a + b, 0);
  const both = shares[at]! + shares[at + 1]!;
  const share = Math.min(Math.max(Math.round(to) - before, 1), both - 1);
  return shares.map((s, i) => (i === at ? share : i === at + 1 ? both - share : s));
}

const python = (value: unknown): string => JSON.stringify(value);

/** The same export from a program. */
export function exportCode(project: Project, format: string, options: Options): string {
  const args = [python(format), '"labels/"'];
  const states = options.states ?? ["done"];
  if (states.join() !== "done") args.push(`state=${python(states)}`);
  if (options.splits?.length) {
    const parts = options.splits.map((s) => `${python(s.name)}: ${s.share}`);
    args.push(`splits={${parts.join(", ")}}`);
    if (options.keep_together) args.push(`keep_together=${python(options.keep_together)}`);
  }
  if (options.include_media) args.push("media=True");
  if (options.all_labels) args.push("everybody=True");
  for (const name of ["suggestions", "gold", "canary"] as const) {
    if (options[name]) args.push(`${name}=True`);
  }
  if (options.finished_since) args.push(`finished_since=${python(options.finished_since)}`);
  if (options.finished_until) args.push(`finished_until=${python(options.finished_until)}`);
  if (options.classes?.length) args.push(`classes=${python(options.classes)}`);
  if (options.batch_ids?.length) args.push(`batch_ids=${python(options.batch_ids)}`);
  const call = `project.export(${args.join(", ")})`;
  const fits = call.length < 72 ? call : `project.export(\n    ${args.join(",\n    ")},\n)`;
  return `import openannotate as oa\n\nproject = oa.Client().projects.get("${project.id}")\n${fits}`;
}

/** Opens the unpacked folder. `files` are names inside of it. */
export function loadCode(format: string, files: string[], modality: Modality): string | null {
  const first = (ending: string) => {
    const name = files.find((f) => f.endsWith(ending));
    return name && python(`labels/${name}`);
  };
  switch (format) {
    case "coco":
      return `from pycocotools.coco import COCO\n\ncoco = COCO(${first(".json")})`;
    case "yolo":
      return 'from ultralytics import YOLO\n\nYOLO("yolo11n.pt").train(data="labels/data.yaml")';
    case "geojson":
      return `import geopandas as gpd\n\nlabels = gpd.read_file(${first(".geojson")})`;
    case "class_folders":
      if (modality === "text")
        return 'from sklearn.datasets import load_files\n\ntrain = load_files("labels/train", encoding="utf-8")';
      return modality === "image"
        ? 'from torchvision.datasets import ImageFolder\n\ntrain = ImageFolder("labels/train")'
        : null;
    case "imagefolder":
      return 'from datasets import load_dataset\n\ndata = load_dataset("imagefolder", data_dir="labels")';
    case "trl_preference":
    case "trl_kto":
    case "trl_sft":
    case "trl_process":
    case "rubric":
    case "verl":
      return 'from datasets import load_dataset\n\ndata = load_dataset("labels")';
    case "openannotate":
    case "healthbench":
    case "rubrics_as_rewards":
    case "ner_jsonl":
    case "doccano":
    case "prodigy": {
      const file = first(".jsonl");
      return file ? `import pandas as pd\n\nlabels = pd.read_json(${file}, lines=True)` : null;
    }
    case "csv":
    case "classification": {
      const file = first(".csv");
      return file ? `import pandas as pd\n\nlabels = pd.read_csv(${file})` : null;
    }
    case "html_tables":
      return `import pandas as pd\n\ntables = pd.read_html(${first(".html")})`;
    case "spacy":
      return `python -m spacy convert ${first(".json") ?? "labels/labels.json"} labels/`;
    case "events": {
      const file = first(".csv");
      return file ? `import pandas as pd\n\nevents = pd.read_csv(${file})` : null;
    }
    case "rows": {
      const file = first(".parquet");
      return file ? `import pandas as pd\n\nlabels = pd.read_parquet(${file})` : null;
    }
    case "wfdb": {
      const file = first(".atr")?.replace(".atr", "");
      return file ? `import wfdb\n\nbeats = wfdb.rdann(${file}, "atr")` : null;
    }
    case "parts": {
      const file = first(".csv");
      return file ? `import pandas as pd\n\nlabels = pd.read_csv(${file})` : null;
    }
    case "edf": {
      const file = first(".edf");
      return file ? `import mne\n\nlabels = mne.read_annotations(${file})` : null;
    }
    case "nifti": {
      const file = first(".nii.gz");
      return file ? `import nibabel as nib\n\nmask = nib.load(${file}).get_fdata()` : null;
    }
    case "dicom_seg": {
      const file = first(".dcm");
      return file ? `import highdicom as hd\n\nmasks = hd.seg.segread(${file})` : null;
    }
    case "webvtt":
      return `import webvtt\n\ncaptions = webvtt.read(${first(".vtt")})`;
    default:
      return null;
  }
}

export const PARTS = ["train", "val", "test"];

/** What was asked for beside what each part gets, and whether they are far from each other. */
export function partsOf(
  shares: number[],
  modality: Modality,
  found?: Schemas["Part"][],
  keepTogether?: string | null,
): { parts: { name: string; share: number; got?: string }[]; isOff: boolean } {
  const parts = PARTS.map((name, i) => ({ name, share: shares[i] ?? 0 })).filter(
    (p) => p.share > 0,
  );
  const total = found?.reduce((sum, p) => sum + p.items, 0);
  const has = new Map(found?.map((p) => [p.name, p]));
  if (!total || parts.some((p) => !has.has(p.name))) return { parts, isOff: false };
  const really = (name: string) => (has.get(name)!.items / total) * 100;
  return {
    parts: parts.map((p) => {
      const { items: n, groups } = has.get(p.name)!;
      const whole = keepTogether && groups ? `, ${groupsOf(groups, keepTogether)}` : "";
      return { ...p, got: `${items(n, modality)}${whole}, ${Math.round(really(p.name))}%` };
    }),
    isOff: parts.some((p) => Math.abs(really(p.name) - p.share) > 2),
  };
}
