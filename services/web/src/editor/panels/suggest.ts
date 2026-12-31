/** What a connected model can be asked about an open task, and which of its answers are new. */
import type { Schemas } from "@/api/client";
import type { Projection } from "../canvas/board";
import { boundsOf, type Form } from "../canvas/convert";
import type { ShapeData } from "../canvas/geometry";
import type { Kind, Label, LabelSchema, Labels, ObjectClass, ShapeKind } from "../types";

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
  /** The classes that it can label. None when it does not label things by class. */
  classIds: string[];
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
  return models.flatMap((model) =>
    model.capabilities.flatMap((able): Offer[] => {
      const { task, modalities, interactive } = able;
      const does = task === "embed" || task === "reply" ? undefined : DOES[task];
      const byClass = task === "detect" || task === "segment";
      if (!does || task === "embed" || task === "reply" || !modalities.includes(modality))
        return [];
      const classIds = byClass
        ? (schema.classes ?? []).filter((c) => c.kinds.length && canLabel(able, c)).map((c) => c.id)
        : [];
      if (byClass && !classIds.length) return [];
      if (task === "classify" && !schema.questions?.length) return [];
      // One that waits for clicks belongs to Smart select.
      if (task === "segment" && interactive) return [];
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
          classIds,
        },
      ];
    }),
  );
}

type Suggested = Pick<Label, "class_id" | "kind"> & { data: unknown };
type Range = { start: number; end: number; target?: string | null };

const DRAWN: readonly Kind[] = ["bbox", "polygon", "polyline", "keypoints", "mask"];
const SAME = 0.8;

/** Whether somebody labeled this already, so that asking twice does not label twice. */
export function isKnown(suggested: Suggested, labels: Labels): boolean {
  for (const label of labels.values()) {
    if (label.class_id === suggested.class_id && saysTheSame(suggested, label)) return true;
  }
  return false;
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
    if (isTrack(a.data) || isTrack(b.data) || pageOf(a) !== pageOf(b)) return false;
    const [p, q] = [boundsOf(formOf(a)), boundsOf(formOf(b))];
    const width = Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0);
    const height = Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0);
    if (width <= 0 || height <= 0) return false;
    const size = (r: typeof p) => (r.x1 - r.x0) * (r.y1 - r.y0);
    return width * height > SAME * (size(p) + size(q) - width * height);
  }
  const [p, q] = [rangeOf(a), rangeOf(b)];
  if (!p || !q || a.kind !== b.kind || (p.target ?? null) !== (q.target ?? null)) return false;
  const shared = Math.min(p.end, q.end) - Math.max(p.start, q.start);
  return shared > 0 && shared > SAME * (p.end - p.start + q.end - q.start - shared);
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
