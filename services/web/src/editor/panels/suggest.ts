/** What a connected model can be asked about an open task, and which of its answers are new. */
import type { Schemas } from "@/api/client";
import type { SentenceModel } from "@/shell/Sentences";
import type { Projection } from "../canvas/board";
import { boundsOf, type Form } from "../canvas/convert";
import type { ShapeData } from "../canvas/geometry";
import type { Kind, Label, LabelSchema, Labels, ObjectClass, ShapeKind, Track } from "../types";
import { firstFrame, shapeAt } from "../video/tracks";

type Task = Schemas["PredictIn"]["task"];

export interface Offer {
  key: string;
  modelId: string;
  name: string;
  task: Task;
  /** What the model does, in words for people. */
  does: string;
  /** What to type for it, when it takes words. A chat needs them. */
  words: string | null;
  /** It can look through a whole video and follow what it finds. */
  follows: boolean;
  /** The classes that it can label. None when it does not label things by class. */
  classIds: string[];
  /** What reads the names of classes that are sentences, where things are found by name. */
  sentences: SentenceModel;
}

const DOES: Partial<Record<Task, string>> = {
  detect: "Finds things and marks them",
  segment: "Finds things and outlines them",
  classify: "Answers the questions",
  transcribe: "Writes down what is said",
  ocr: "Reads the text",
  chat: "Answers a question about it",
};

/** An outline can be made into every other shape of an area, but a box into nothing else. */
const OUTLINES: readonly string[] = ["mask", "polygon"];

/** The same rule as `_can_label` in assist.py. */
function canLabel(able: Schemas["Capability"], wanted: ObjectClass): boolean {
  const { classes = [], kinds = [] } = able;
  const isIt = (c: { id: string; name: string }) =>
    c.id === wanted.id || c.name.toLowerCase() === wanted.name.toLowerCase();
  if (classes.length && !classes.some(isIt)) return false;
  const outlines = kinds.some((k) => OUTLINES.includes(k));
  return (
    !kinds.length ||
    wanted.kinds.some((k) => kinds.includes(k) || (outlines && [...OUTLINES, "bbox"].includes(k)))
  );
}

/** What the connected models can do for this kind of item with this label schema. */
export function offersFor(
  models: readonly Schemas["ModelOut"][],
  modality: string,
  schema: LabelSchema,
): Offer[] {
  const { classes = [], questions = [] } = schema;
  // Criteria are drafted where they are written, see RubricWriter.tsx.
  if (!classes.length && questions.length && questions.every((q) => q.type === "rubric")) return [];
  // The built-in one has a button of its own, see FindAll.tsx.
  const connected = models.filter((m) => m.kind !== "built-in");
  const isSeen = modality === "image" || modality === "video";
  return connected.flatMap((model) =>
    model.capabilities.flatMap((able): Offer[] => {
      const { task, modalities, interactive } = able;
      const isNames = task === "detect" && (modality === "text" || modality === "chat");
      // A model that marks passages in a time series hears nobody speak.
      const marks = task === "transcribe" && modality === "series";
      const does = isNames
        ? "Finds names and other words and marks them"
        : task === "embed" || task === "reply"
          ? undefined
          : DOES[marks ? "detect" : task];
      const byClass = task === "detect" || task === "segment";
      if (!does || task === "embed" || task === "reply" || !modalities.includes(modality))
        return [];
      const classIds = byClass
        ? classes.filter((c) => c.kinds.length && canLabel(able, c)).map((c) => c.id)
        : [];
      if (byClass && !classIds.length) return [];
      if (task === "classify" && !questions.some((q) => q.type !== "rubric")) return [];
      // One that waits for clicks belongs to Smart select.
      if (task === "segment" && interactive) return [];
      // Finding organs takes longer than somebody waits. It runs over the project before.
      if (modality === "volume" && able.classes?.length && !interactive) return [];
      const reads = model.kind === "openai" && (task === "detect" || task === "classify");
      const words =
        task === "chat"
          ? "What do you want to know?"
          : task === "transcribe"
            ? "Names and words it may not know"
            : reads
              ? "What it should watch out for"
              : null;
      return [
        {
          key: `${model.id} ${task}`,
          modelId: model.id,
          name: model.name,
          task,
          does,
          words,
          follows: task === "detect" && model.kind === "http" && modality === "video",
          classIds,
          sentences:
            task === "detect" && model.kind === "http" && !able.classes?.length && isSeen
              ? (able.sentences ?? null)
              : undefined,
        },
      ];
    }),
  );
}

type Suggested = Pick<Label, "class_id" | "kind"> & { data: unknown };
type Range = { start: number; end: number; target?: string | null };

const DRAWN: readonly Kind[] = ["bbox", "polygon", "polyline", "keypoints", "mask", "table"];
const SAME = 0.8;
/** For shapes, because people draw looser or tighter than a model. Two things rarely share this much. */
const SAME_PLACE = 0.5;
const SAME_MOMENT = 60; // milliseconds: no two beats of a heart are closer
const LOOKS = 50; // frames that are compared of two tracks

/** What nobody labeled yet. A day of an ECG has 100,000 beats, so moments are looked up by time. */
export function newAmong<S extends Suggested>(found: readonly S[], labels: Labels): S[] {
  const moments = Float64Array.from(
    [...labels.values()].flatMap((label) => momentOf(label) ?? []),
  ).sort();
  return found.filter((one) => {
    const moment = momentOf(one);
    if (moment === null) return !isKnown(one, labels);
    let from = 0;
    for (let to = moments.length; from < to; ) {
      const middle = (from + to) >> 1;
      if (moments[middle]! < moment - SAME_MOMENT) from = middle + 1;
      else to = middle;
    }
    return !(moments[from]! <= moment + SAME_MOMENT);
  });
}

/** Whether somebody labeled this already, so that asking twice does not label twice. */
export function isKnown(suggested: Suggested, labels: Labels): boolean {
  const moment = momentOf(suggested);
  for (const label of labels.values()) {
    // Somebody who says that this beat is not normal has said that there is one.
    const other = moment === null ? null : momentOf(label);
    if (other !== null && Math.abs(other - moment!) <= SAME_MOMENT) return true;
    if (label.class_id === suggested.class_id && saysTheSame(suggested, label)) return true;
  }
  return false;
}

/** Whether there is a label in the same place, of whatever class. */
export const placeTaken = (suggested: Suggested, labels: Iterable<Label>): Label | undefined =>
  [...labels].find((l) => DRAWN.includes(l.kind) && saysTheSame(suggested, l));

/** When a label is that marks a moment in a time series, and null for every other. */
function momentOf({ kind, data }: Suggested): number | null {
  if (kind !== "segment") return null;
  const { start_ms, end_ms } = data as { start_ms: number; end_ms: number };
  return start_ms === end_ms ? start_ms : null;
}

/** The labels as they are in one picture of several, such as a frame of a video. */
export const seenIn = (picture: Projection, labels: Labels): Labels =>
  new Map(
    [...labels].flatMap(([id, label]) => {
      if (!DRAWN.includes(label.kind)) return [[id, label]];
      const data = picture.read(label);
      return data ? [[id, { ...label, data } as Label]] : [];
    }),
  );

/** What a model found in one picture of several, as if somebody had drawn it there. */
export function madeIn(picture: Projection, label: Label): Label {
  if (!DRAWN.includes(label.kind) || isTrack(label.data)) return label;
  const drawn = { ...label, data: picture.fresh(label.data as ShapeData) } as Label;
  return { ...drawn, ...picture.adopt?.(drawn) } as Label;
}

function saysTheSame(a: Suggested, b: Suggested): boolean {
  if (a.kind === "answer" && b.kind === "answer") return targetOf(a) === targetOf(b);
  if (DRAWN.includes(a.kind) && DRAWN.includes(b.kind)) {
    if (isTrack(a.data) && isTrack(b.data)) return goTogether(a, b);
    if (isTrack(a.data) || isTrack(b.data) || pageOf(a) !== pageOf(b)) return false;
    return overlap(formOf(a), formOf(b)) > SAME_PLACE;
  }
  const [p, q] = [rangeOf(a), rangeOf(b)];
  if (!p || !q || a.kind !== b.kind || (p.target ?? null) !== (q.target ?? null)) return false;
  const shared = Math.min(p.end, q.end) - Math.max(p.start, q.start);
  return shared > 0 && shared > SAME * (p.end - p.start + q.end - q.start - shared);
}

/** The area that two shapes share, as a part of what both of them cover. */
function overlap(a: Form, b: Form): number {
  const [p, q] = [boundsOf(a), boundsOf(b)];
  const width = Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0);
  const height = Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0);
  if (width <= 0 || height <= 0) return 0;
  const size = (r: typeof p) => (r.x1 - r.x0) * (r.y1 - r.y0);
  return (width * height) / (size(p) + size(q) - width * height);
}

/** Whether two tracks are in the same place in most of the frames that both have. */
function goTogether(a: Suggested, b: Suggested): boolean {
  const [p, q] = [a.data as Track, b.data as Track];
  const last = (t: Track) => t.end_frame ?? Number.POSITIVE_INFINITY;
  const from = Math.max(firstFrame(p), firstFrame(q));
  // A track without an end stays where its last keyframe is.
  const lastKeyframe = Math.max(p.keyframes.at(-1)!.frame, q.keyframes.at(-1)!.frame);
  const to = Math.min(last(p), last(q), Math.max(lastKeyframe, from));
  let both = 0;
  let same = 0;
  for (let frame = from; frame <= to; frame += Math.ceil((to - from + 1) / LOOKS)) {
    const [one, other] = [shapeAt(p, frame), shapeAt(q, frame)];
    if (!one || !other) continue;
    both++;
    const share = overlap(formOf({ ...a, data: one }), formOf({ ...b, data: other }));
    if (share > SAME_PLACE) same++;
  }
  return same > both / 2;
}

const formOf = ({ kind, data }: Suggested) => ({ kind: kind as ShapeKind, data }) as Form;
const isTrack = (data: unknown) => "keyframes" in (data as object);
const pageOf = ({ data }: Suggested) => (data as { page?: number | null }).page ?? null;
const targetOf = ({ data }: Suggested) => (data as { target?: string | null }).target ?? null;

function rangeOf({ kind, data }: Suggested): Range | null {
  if (kind === "span") return data as Range;
  if (kind !== "segment") return null;
  const { start_ms, end_ms } = data as { start_ms: number; end_ms: number };
  return { start: start_ms, end: end_ms };
}
