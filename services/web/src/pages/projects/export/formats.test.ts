import { expect, test } from "vitest";
import type { Project } from "@/shell/project";
import { byPurpose, type Format, fitOf, labelsInWords, moveBorder, partsOf, rank } from "./formats";

const format = (id: string, kinds: string[], lossless = false) =>
  ({ id, name: id, kinds, lossless, can_export: true, modalities: ["image"] }) as Format;
const SHAPES = ["bbox", "polygon", "mask", "keypoints"];
const STEPS = { scope: "message", type: "boolean", stop_after: [false] };
const EVERY = ["image", "text", "chat", "audio", "video", "volume"];
const made = (id: string, modalities: string[], kinds: string[]) =>
  ({ ...format(id, kinds), modalities }) as Format;
const ALL = [
  { ...format("openannotate", [], true), modalities: EVERY } as Format,
  made("classification", EVERY, [...SHAPES, "answer", "segment", "span"]),
  made("label_studio", EVERY, [...SHAPES, "answer", "relation", "segment", "span"]),
  made("coco", ["image"], SHAPES),
  made("geojson", ["image"], [...SHAPES, "polyline"]),
  made("class_folders", ["image", "audio", "video"], ["answer"]),
  made("imagefolder", ["image"], ["answer", "bbox"]),
  made("nifti", ["volume"], ["bbox", "mask", "polygon"]),
  made("mot", ["video"], ["bbox"]),
  made("activitynet", ["video"], ["segment"]),
  made("sound_events", ["audio", "video"], ["segment"]),
  made("rttm", ["audio", "video"], ["segment"]),
  made("nemo", ["audio", "video"], ["answer", "segment"]),
  made("spacy", ["chat", "text"], ["answer", "span"]),
  made("ner_jsonl", ["chat", "text"], ["relation", "span"]),
  made("trl_preference", ["chat"], ["answer"]),
  made("trl_process", ["chat"], ["answer"]),
];
const boxes = {
  modality: "image",
  format_modalities: ["image"],
  workflow: {},
  label_schema: { classes: [{ id: "car", name: "Car", kinds: ["bbox"] }] },
} as unknown as Project;

test("formats are grouped by what they are for, the best first and other tools last", () => {
  const formats = [
    format("cvat", ["bbox"]),
    format("openannotate", [], true),
    format("yolo", ["bbox"]),
    format("classification", ["answer"]),
    format("coco", ["bbox"]),
  ];
  const { fitting, empty } = rank(formats, boxes);
  const groups = byPurpose(fitting).map((g) => [g.name, g.formats.map((f) => f.format.id)]);
  expect(groups).toEqual([
    ["Train a detector", ["coco", "yolo"]],
    ["Keep everything", ["openannotate"]],
    ["Go on in another tool", ["cvat"]],
  ]);
  expect(empty.map((f) => f.id)).toEqual(["classification"]);
});

test("a folder for each class is for one question with one answer", () => {
  const folders = made("class_folders", ["image"], ["answer"]);
  const kind = { id: "kind", title: "Kind", type: "select" };
  const held = (questions: object[], classes: object[] = []) =>
    fitOf(folders, { ...boxes, label_schema: { classes, questions } } as unknown as Project);
  expect(held([kind])).toBe("all");
  expect(held([kind, { ...kind, id: "season" }])).toBe("some");
  expect(held([kind], boxes.label_schema.classes)).toBe("some");
  expect(
    held([
      { ...kind, type: "multiselect" },
      { ...kind, type: "text" },
    ]),
  ).toBe("none");
});

test("the table for Excel is for answers, marked words and boxes with a text", () => {
  const table = made("classification", ["image", "text"], [...SHAPES, "answer", "span"]);
  const place = (classes: object[], questions: object[] = []) =>
    fitOf(table, {
      ...boxes,
      label_schema: { classes, questions },
    } as unknown as Project);
  const total = { ...mark("Total", "bbox"), attributes: [{ id: "text", type: "text" }] };
  expect(place([total])).toBe("all");
  expect(place([mark("Person", "span")])).toBe("all");
  expect(place([total, mark("Stamp", "bbox")])).toBe("some");
  expect(place([mark("Car", "bbox")], [ask("Complete?")])).toBe("some");
  expect(place([mark("Car", "bbox")])).toBe("none");
});

test("tables come as tables before they come as boxes, and everything says what it is for", () => {
  const project = {
    ...{ modality: "document", format_modalities: ["document"], workflow: {} },
    label_schema: { classes: [mark("Line items", "table")] },
  } as unknown as Project;
  const formats = [
    made("coco", ["document"], [...SHAPES, "table"]),
    made("pubtables", ["document"], ["table"]),
    made("html_tables", ["document"], ["table"]),
    made("csv_boxes", ["document"], ["bbox"]),
  ];
  const { fitting, empty } = rank(formats, project);
  expect(byPurpose(fitting).map((g) => [g.name, g.formats.map((f) => f.format.id)])).toEqual([
    ["Get the tables", ["html_tables"]],
    ["Train a model that reads tables", ["pubtables"]],
    ["Train a detector", ["coco"]],
  ]);
  expect(empty.map((f) => f.id)).toEqual(["csv_boxes"]);
});

test("corrected answers in a chat reach the formats that train a model, and remarks do not", () => {
  const [pairs, whole] = ["trl_preference", "trl_sft"].map((id) => made(id, ["chat"], ["answer"]));
  const place = (more: object) =>
    [pairs!, whole!].map((format) =>
      fitOf(format, {
        ...{ modality: "chat", format_modalities: ["chat"], workflow: {} },
        label_schema: { questions: [ask("良い答え", { type: "text", scope: "message", ...more })] },
      } as unknown as Project),
    );
  expect(place({ rewrites: true })).toEqual(["all", "some"]);
  expect(place({})).toEqual(["none", "none"]);
});

const ask = (title: string, more: object = {}) => ({ id: title, title, type: "select", ...more });
const mark = (name: string, ...kinds: string[]) => ({ id: name, name, kinds });
const must = { required: true };

// What the ready-made label schemas in openannotate_server/templates have, without the details.
test.each([
  ["object detection with a check", "image", ["bbox"], [ask("Complete?")], "coco"],
  ["photos of roads", "image", ["polyline", "polygon", "bbox"], [ask("Weather", must)], "coco"],
  ["X-rays with a report", "volume", ["bbox"], [ask("Normal?", must)], "coco"],
  ["organs", "volume", ["mask"], [ask("Complete?")], "nifti"],
  ["objects in videos and events", "video", ["bbox", "bbox", "segment"], [], "mot"],
  ["sounds", "audio", ["segment", "segment"], [ask("Complete?", must)], "sound_events"],
  ["names in texts", "text", ["span", "span"], [ask("Language")], "spacy"],
  ["photos to sort", "image", [], [ask("What is it?")], "classification"],
  ["texts to sort", "text", [], [ask("Topic"), ask("Urgent?")], "classification"],
  ["tone, with words", "text", ["span"], [ask("Tone", must), ask("Topic", must)], "classification"],
  [
    "agent runs",
    "chat",
    [],
    [ask("Right?", { scope: "message", type: "boolean" })],
    "classification",
  ],
  ["steps", "chat", [], [ask("Right?", STEPS)], "trl_process"],
  ["pairs", "chat", [], [ask("Which is better?", { type: "preference" })], "trl_preference"],
  ["translations", "chat", ["span", "span"], [ask("Good?", must)], "openannotate"],
])("%s are exported as people of that field expect", (_, modality, kinds, questions, best) => {
  const project = {
    modality,
    format_modalities: modality === "volume" ? ["volume", "image"] : [modality],
    workflow: {},
    label_schema: { classes: kinds.map((k, n) => mark(`class ${n}`, k)), questions },
  } as unknown as Project;
  expect(rank(ALL, project).fitting[0]!.format.id).toBe(best);
});

test("criteria of each prompt go to what grades and trains by them, from both of their projects", () => {
  const asks = (question: object) =>
    ({
      modality: "chat",
      format_modalities: ["chat"],
      workflow: {},
      label_schema: { questions: [{ id: "q", title: "Q", ...question }] },
    }) as unknown as Project;
  const fits = (question: object) =>
    ["rubric", "healthbench", "verl", "rubrics_as_rewards"].map((id) =>
      fitOf(made(id, ["chat"], ["answer"]), asks(question)),
    );
  expect(fits({ type: "boolean", scope: "criterion" })).toEqual(["all", "all", "all", "some"]);
  expect(fits({ type: "rubric" })).toEqual(["none", "all", "all", "all"]);
  expect(fits({ type: "boolean", scope: "response" })).toEqual(["some", "none", "none", "none"]);
});

test("links between names need a format with a place for them, and speech one for its words", () => {
  const project = (modality: string, name: string, kind: string, relations: object[]) =>
    ({
      ...{ modality, format_modalities: [modality], workflow: {} },
      label_schema: { classes: [mark(name, kind)], relations },
    }) as unknown as Project;
  const best = (p: Project) => rank(ALL, p).fitting[0]!.format.id;
  expect(best(project("text", "Person", "span", []))).toBe("spacy");
  expect(best(project("text", "Person", "span", [{ id: "works", name: "Works for" }]))).toBe(
    "ner_jsonl",
  );
  expect(best(project("audio", "Speaker 1", "segment", []))).toBe("nemo");
});

test("boxes and answers are counted apart, in words", () => {
  const { label_schema } = boxes;
  expect(labelsInWords(82, 25, label_schema)).toBe("57 boxes, 25 answers");
  expect(labelsInWords(1, 0, label_schema)).toBe("1 box");
  expect(labelsInWords(0, 0, { questions: [] })).toBe("0 answers");
  const mixed = { classes: [{ ...label_schema.classes![0]!, kinds: ["bbox", "mask"] }] };
  expect(labelsInWords(3, 1, mixed as Project["label_schema"])).toBe("2 marks, 1 answer");
});

test("moving a border changes its two neighbors and leaves something for both", () => {
  expect(moveBorder([80, 10, 10], 0, 70)).toEqual([70, 20, 10]);
  expect(moveBorder([80, 10, 10], 1, 85)).toEqual([80, 5, 15]);
  expect(moveBorder([80, 10, 10], 1, 20)).toEqual([80, 1, 19]);
  expect(moveBorder([80, 20], 0, 120)).toEqual([99, 1]);
});

test("a split says what its parts hold, and when that is not what was asked for", () => {
  const found = (train: number, val: number, groups = 0) => [
    { name: "train", items: train, groups },
    { name: "val", items: val, groups },
  ];
  const few = partsOf([80, 20], "image", found(29, 11));
  expect(few.parts.map((p) => p.got)).toEqual(["29 images, 73%", "11 images, 28%"]);
  expect(few.isOff).toBe(true);
  expect(partsOf([80, 20], "image", found(79, 21)).isOff).toBe(false);
  const whole = partsOf([80, 20], "image", found(79, 21, 2), "metadata:video");
  expect(whole.parts[1]!.got).toBe("21 images, 2 videos, 21%");
  expect(partsOf([80, 20], "image").parts[0]!.got).toBeUndefined();
});
