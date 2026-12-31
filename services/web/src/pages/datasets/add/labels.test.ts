import { expect, it } from "vitest";
import { pack } from "@/pages/projects/import/pack";
import { areExported, labelsAmong } from "./labels";

const file = (path: string, text = "x") => ({ path, file: new File([text], path) });
const pictures = [file("set/images/a.jpg"), file("set/images/b.jpg")];
const found = async (...more: ReturnType<typeof file>[]) =>
  (await labelsAmong([...pictures, ...more])).map((f) => f.path);

it("finds the labels of YOLO, COCO, Pascal VOC, LabelMe and GeoJSON beside pictures", async () => {
  const yolo = [
    file("set/labels/a.txt", "3 0.5 0.5 0.25 1e-3\n0 0.1 0.2 0.3 0.4 0.9\n"),
    file("set/labels/b.txt", ""),
    file("set/classes.txt", "cat\ndog"),
  ];
  expect(await found(...yolo)).toEqual(yolo.map((f) => f.path));
  const images = JSON.stringify(Array(9000).fill({ id: 1, file_name: "a.jpg" }));
  const coco = `{"info": {}, "images": ${images}, "annotations": [${`{"image_id": 1},`.repeat(9000)}{}]}`;
  expect(await found(file("set/train.json", coco), file("results.json", "[]"))).toEqual([
    "set/train.json",
  ]);
  const voc = "<annotation><size><width>1</width></size></annotation>";
  expect(await found(file("set/Annotations/a.xml", voc))).toEqual(["set/Annotations/a.xml"]);
  const labelMe = `{"version": "5.4.1", "shapes": [{"label": "cat", "points": [[1, 2], [3, 4]]}]}`;
  expect(await found(file("set/images/a.json", labelMe))).toEqual(["set/images/a.json"]);
  const layer = `{"type": "FeatureCollection", "name": "roofs", "features": []}`;
  expect(await found(file("set/roofs 2025.geojson", layer))).toEqual(["set/roofs 2025.geojson"]);
});

it("finds tables of boxes, VIA and labels in metadata beside pictures", async () => {
  const labels = [
    file("set/boxes.csv", "ImageID,LabelName,X Min,XMax,YMin,YMax\na,cat,0.1,0.2,0.3,0.4"),
    file("set/annotations.csv", "images/a.jpg,,,,,\nimages/b.jpg,1,2,3,4,cat"),
    file("set/wheat.csv", `image_id;width;height;bbox\na;100;80;"[1, 2, 3, 4]"`),
    file(
      "set/via.json",
      `{"a.jpg5": {"filename": "a.jpg", "regions": [{"shape_attributes": {}}]}}`,
    ),
    file("set/via.csv", "#filename,region_shape_attributes,region_attributes"),
    file("set/images/metadata.jsonl", `{"file_name": "a.jpg", "objects": {"bbox": []}}`),
    file("set/metadata.csv", "file_name,label\na.jpg,cat"),
    file("set/metadata.parquet", `PAR1${"x".repeat(99999)}\tfile_name\x05label\x15PAR1`),
  ];
  const texts = "<sst><si><t>image</t></si><si><t>bbox</t></si><si><t>a.jpg</t></si></sst>";
  const book = new File([await pack([file("xl/sharedStrings.xml", texts)])], "boxes.xlsx");
  labels.push({ path: "set/boxes.xlsx", file: book });
  for (const one of labels) {
    expect(await found(one)).toEqual([one.path]);
    const zip = new File([await pack([...pictures, one])], "set.zip");
    expect(await areExported([{ path: "set.zip", file: zip }])).toBe(true);
  }
  expect(await areExported([labels[3]!])).toBe(true);
});

it("knows what other tools export, also in an archive", async () => {
  const zip = async (...files: ReturnType<typeof file>[]) => [
    { path: "export.zip", file: new File([await pack(files)], "export.zip") },
  ];
  const yolo = [file("README.roboflow.txt", "Exported"), file("set/labels/a.txt", "0 .5 .5 .1 .1")];
  expect(await areExported(await zip(...pictures, ...yolo))).toBe(true);
  expect(await areExported(await zip(...pictures, file("README.txt", "Photos")))).toBe(false);
  const cvat = file("annotations.xml", "<?xml?>\n<annotations>\n  <version>1.1</version>");
  expect(await areExported(await zip(cvat))).toBe(true);
  const whole = {
    "project-1.json": `[{"id": 1, "annotations": [{"completed_by": 1, "result": []}], "data": {}}]`,
    "prodigy.jsonl": `{"text": "Hello", "_input_hash": 1, "_task_hash": 2, "answer": "accept"}`,
    ".argilla/settings.json": `{"guidelines": null, "fields": [], "questions": [{"name": "tone"}]}`,
    "doccano.jsonl": `{"id": 1, "text": "Ada in Kiel", "label": [[0, 3, "Person"]]}`,
    "export.json": `{"format": "openannotate/1", "project": "7"}`,
    "Export.ndjson": `{"data_row": {"id": "c", "row_data": "https://x/a.jpg"}, "media_attributes": {}}`,
    "output.manifest": `{"source-ref": "s3://b/a.jpg"}\n{"source-ref": "s3://b/b.jpg", "pets": {}, "pets-metadata": {"type": "groundtruth/object-detection"}}`,
  };
  for (const [name, text] of Object.entries(whole)) {
    expect(await areExported([file(name, text)])).toBe(true);
    expect(await areExported(await zip(file(name, text)))).toBe(true);
  }
  const many = Array.from({ length: 30 }, (_, i) => file(`media/${i}.jpg`));
  expect(await areExported([...many, file("project-1.json", whole["project-1.json"])])).toBe(true);
  expect(await areExported([file("mails.json", `[{"text": "Hello", "annotations": []}]`)])).toBe(
    false,
  );
});

it("knows texts with names marked in them, also in an archive", async () => {
  const brat = [
    file("set/a.txt", "Ada in Kiel"),
    file("set/a.ann", "T1\tPerson 0 3\tAda\n#1\tAnnotatorNotes T1\tsure\n"),
    file("set/b.ann", ""),
    file("set/annotation.conf", "[entities]"),
  ];
  expect((await labelsAmong(brat)).map((f) => f.path)).toEqual(brat.slice(1).map((f) => f.path));
  expect(await areExported([{ path: "a.zip", file: new File([await pack(brat)], "a.zip") }])).toBe(
    true,
  );
  expect(await labelsAmong([file("a.txt", "Ada"), file("a.ann", "a note")])).toEqual([]);
  const marked = [
    `{"tokens": ["Ada", "left"], "ner_tags": [1, 0]}`,
    `{"words": ["Ada", "left"], "labels": ["B-PER", "O"]}`,
    `[{"tokenized_text": ["Ada", "left"], "ner": [[0, 0, "person"]]}]`,
    `{"text": "Ada left", "ents": [{"start": 0, "end": 3, "label": "PER"}]}`,
    `{"text": "Ada left", "entities": []}\n{"text": "Ada", "entities": [{"end": 3, "start": 0}]}`,
    `[["Ada left", {"entities": [[0, 3, "PER"]]}]]`,
    `["Ada left", {"entities": [[0, 3, "PER"]]}]`,
    `[null, ["Ada left", {"entities": [[0, 3, "PER"]]}]]`,
    `{"classes": ["PER"], "annotations": [null, ["Ada left", {"entities": [[0, 3, "PER"]]}]]}`,
    `[{"id": 0, "paragraphs": [{"sentences": [{"tokens": [{"orth": "Ada", "ner": "U-PER"}]}]}]}]`,
  ];
  for (const text of marked) expect(await areExported([file("x.json", text)])).toBe(true);
  const parquet = "PAR1\x15\x06tokens\x15\x08ner_tags\x15PAR1";
  expect(await areExported([file("train.parquet", parquet)])).toBe(true);
  const hub = await pack([file("README.md", "# News"), file("data/train.parquet", parquet)]);
  expect(await areExported([{ path: "hub.zip", file: new File([hub], "hub.zip") }])).toBe(true);
});

it("leaves alone what may be something else", async () => {
  expect(
    await found(
      file("set/images/a.txt", "A cat on a mat"),
      file("notes.txt", "1 2 3 4 5"),
      file("package.json", `{"images": ["a.jpg"]}`),
      file("set/photos.csv", "file_name,photographer,width,height\na.jpg,Ada,640,480"),
      file("set/track.csv", "time,x,y,width,height\n1,2,3,4,5"),
      file("set/images/metadata.jsonl", `{"file_name": "a.jpg", "text": "A label, and a 'bbox'"}`),
      file("set/sizes.csv", "run 1,2,3,4,5,6"),
    ),
  ).toEqual([]);
  expect(await labelsAmong([file("a.txt", "1 2 3 4 5")])).toEqual([]);
  const toLabel = [
    `{"tokens": ["Ada", "left"], "tags": ["news", "short"]}`,
    `{"response": "Hello", "tokens": ["Hel", "lo"]}`,
    `{"text": "Ada left", "labels": ["good"]}`,
    `{"text": "Ada left", "spans": [{"start": 0.5, "end": 1.5}]}`,
  ];
  for (const text of toLabel) expect(await areExported([file("x.jsonl", text)])).toBe(false);
  expect(await areExported([file("x.parquet", "PAR1\x15\x04text\x15\x06tokens\x15PAR1")])).toBe(
    false,
  );
});

it("knows transcripts and moments of recordings beside them, also in an archive", async () => {
  const clips = [file("set/clips/a 1.mp3"), file("set/clips/b.mp3")];
  const segment = `{"id": 0, "start": 0.0, "end": 2.5, "text": " Hi.", "tokens": [1]}`;
  const labels = {
    "set/clips/a 1.json": `{"text": " Hi.", "segments": [${segment}], "language": "en"}`,
    "set/clips/b.json": `{"segments": [], "word_segments": [], "language": "en"}`,
    "set/notes.eaf": `<?xml version="1.0"?>\n<ANNOTATION_DOCUMENT AUTHOR="">`,
    "set/train.tsv": "client_id\tpath\tsentence\nx\ta 1.mp3\tHi\n",
    "set/metadata.csv": "a 1|Hi, you, 5|Hi, you, five\n",
    "set/events.csv": "file,start_time,end_time,label\nC:\\sounds\\b.mp3,1,2,dog\n",
    "set/kinetics.csv": "label,youtube_id,time_start,time_end\ndance,b,1,2\n",
    "set/segments.csv": '# made\n# YTID, start_seconds, end_seconds, labels\nb, 0.0, 9.0, "x"\n',
    "set/a 1.Table.1.selections.txt": "Selection\tBegin Time (s)\tEnd Time (s)\n1\t0.5\t1\n",
  };
  for (const [name, text] of Object.entries(labels)) {
    const all = [...clips, file(name, text)];
    expect((await labelsAmong(all)).map((f) => f.path)).toEqual([name]);
    const zip = new File([await pack(all)], "set.zip");
    expect(await areExported([{ path: "set.zip", file: zip }])).toBe(true);
  }
  expect(await areExported([file("a.json", labels["set/clips/a 1.json"])])).toBe(true);
  expect(await areExported([file("a.eaf", labels["set/notes.eaf"])])).toBe(true);
  const others = [
    file("set/people.csv", "file,speaker\na 1.mp3,Ann\n"),
    file("set/texts.csv", "file,text\nletter.txt,Dear Ann\n"),
    file("set/a 1.txt", "Hi, this is only a note\nabout 5 | 6 things"),
    file("set/walk.csv", "time,x,y\n0,1,2\n"),
    file("set/a 1.json", `{"title": "A song"}`),
  ];
  expect(await labelsAmong([...clips, ...others])).toEqual([]);
});

it("knows subtitles and what speech services write by the recording that they are called like", async () => {
  const cue = "00:00:01,000 --> 00:00:02,000\nHi\n";
  const long = "word ".repeat(20_000);
  const json = {
    cpp: `{\n\t"systeminfo": "NEON",\n\t"result": {},\n\t"transcription": [\n\t\t{`,
    face: `{"text": "${long}", "chunks": [{"text": " Hi.", "timestamp": [0.0, 2.5]}]}`,
    amazon: `{"jobName": "x", "results": {"transcripts": [{"transcript": "Hi."}], "items": []}}`,
    deepgram: `{"metadata": {"models": ["x"]}, "results": {"channels": [{"alternatives": [`,
    assembly: `{"utterances": [{"speaker": "A", "text": "Hi.", "start": 0, "end": 9, "confidence": 1, `,
  };
  const labels = [
    ["call-1.srt", `1\n${cue}`],
    ["call-1.en.vtt", `WEBVTT\n\n${cue}`],
    ["call-1.TextGrid", "\0o\0o\0T"],
    ["speakers.rttm", "SPEAKER call-1 1 0.0 2.0 <NA> <NA> Ann <NA> <NA>\n"],
    ["words.ctm", ";; made\ncall-1 1 0.0 0.5 hi\n"],
    ...Object.values(json).map((text) => ["call-1.wav.json", text]),
  ] as const;
  for (const [name, text] of labels) {
    const all = [file("set/call-1.wav"), file("set/b.wav"), file(`set/${name}`, text)];
    expect((await labelsAmong(all)).map((f) => f.path)).toEqual([`set/${name}`]);
    const zip = new File([await pack(all)], "set.zip");
    expect(await areExported([{ path: "set.zip", file: zip }])).toBe(true);
    expect(await areExported([file(name, text)])).toBe(name.endsWith(".json"));
  }
  const film = [file("film.mp4"), file("film.srt", `1\n${cue}`)];
  expect(await labelsAmong(film)).toEqual([film[1]]);
  const others = [
    file("other.srt", cue),
    file("other.rttm", "SPEAKER other 1 0.0 2.0 <NA> <NA> Ann <NA> <NA>\n"),
    file("film.json", `{"words": [{"text": "Hi", "start": 0, "end": 2}]}`),
  ];
  expect(await labelsAmong([film[0]!, ...others])).toEqual([]);
});
