/** Files that visitors bring. They are read in this tab, and no request ever contains them. */
import { newId, type Workspace } from "@/editor/types";
import type { KindId } from "../kinds";

type Schema = Workspace["label_schema"];
type Item = Partial<Workspace["item"]>;

const COLORS = ["#0072B2", "#E69F00", "#009E73", "#CC79A7"];

const classes = (kinds: string[], names: string[]) =>
  ({
    classes: names.map((name, i) => ({ id: `class_${i + 1}`, name, color: COLORS[i], kinds })),
    questions: [],
    relations: [],
  }) as unknown as Schema;

/** Opens a file: which editor it needs, what is known about it, and classes to start with. */
async function read(file: File): Promise<{ kind: KindId; item: Item; schema: Schema }> {
  const url = URL.createObjectURL(file);
  if (file.type.startsWith("image/")) {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    const { naturalWidth: width, naturalHeight: height } = picture;
    const schema = classes(["polygon", "bbox"], ["Thing", "Another thing", "Background"]);
    return { kind: "outline", item: { modality: "image", url, width, height }, schema };
  }
  if (file.type === "application/pdf")
    return {
      kind: "invoice",
      item: { modality: "document", url },
      schema: classes(["bbox"], ["Name", "Date", "Number", "Amount"]),
    };
  if (file.type.startsWith("audio/")) {
    const { duration_ms, peaks } = await listen(file);
    const peaks_url = URL.createObjectURL(new Blob([peaks]));
    return {
      kind: "voice",
      item: { modality: "audio", url, duration_ms, peaks_url },
      schema: classes(["segment"], ["Speaker 1", "Speaker 2", "Noise"]),
    };
  }
  if (file.type.startsWith("text/") || /\.(txt|md)$/i.test(file.name)) {
    const text = (await file.text()).slice(0, 200_000);
    return {
      kind: "text",
      item: { modality: "text", content: { text } },
      schema: classes(["span"], ["Person", "Organization", "Place", "Date"]),
    };
  }
  throw new Error(
    "The demo opens pictures (JPEG, PNG, WebP), PDFs, texts and sound. The installed product also opens video, point clouds, TIFF and more.",
  );
}

/** How long a recording is, and its waveform as the server makes it: 100 signed bytes a second. */
async function listen(file: File): Promise<{ duration_ms: number; peaks: Int8Array<ArrayBuffer> }> {
  const context = new OfflineAudioContext(1, 1, 16_000);
  const sound = await context.decodeAudioData(await file.arrayBuffer());
  const wave = sound.getChannelData(0);
  const step = sound.sampleRate / 50;
  const peaks = new Int8Array(2 * Math.ceil(wave.length / step));
  for (let i = 0; i < peaks.length / 2; i++) {
    let [low, high] = [0, 0];
    for (let at = Math.floor(i * step); at < Math.min((i + 1) * step, wave.length); at++) {
      low = Math.min(low, wave[at]!);
      high = Math.max(high, wave[at]!);
    }
    peaks.set([Math.max(-127, low * 127), Math.min(127, high * 127)], i * 2);
  }
  return { duration_ms: Math.round(sound.duration * 1000), peaks };
}

/** Makes a task of a file. */
export async function taskFor(file: File, like: Workspace) {
  const { kind, item, schema } = await read(file).catch((error) => {
    // What browsers say about a broken file is not written for people.
    if (error instanceof DOMException) throw new Error(`${file.name} could not be opened`);
    throw error;
  });
  const workspace: Workspace = {
    ...like,
    task: { ...like.task, id: newId() },
    project: { ...like.project, id: newId(), name: "Your file" },
    item: {
      ...like.item,
      id: newId(),
      key: file.name,
      media_type: file.type,
      url: null,
      content: null,
      width: null,
      height: null,
      metadata: {},
      ...item,
    },
    response_order: [],
    former_parts: [],
    label_schema: schema,
    work: like.work && { ...like.work, id: newId(), version: 0 },
    annotations: [],
    comments: [],
  };
  return { kind, workspace };
}
