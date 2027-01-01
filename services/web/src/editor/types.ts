/** What editors work with. The shapes come from the server's label contract (labels.py). */
import type { Schemas } from "@/api/client";

export type Workspace = Schemas["Workspace"];
/** What a person wrote to models while labeling, and what they answered. */
export type Turn = Schemas["TurnOut"];
export type LabelSchema = Schemas["LabelSchema"];
export type ObjectClass = Schemas["ObjectClass"];
export type Attribute = Schemas["Attribute"];
export type Question = Schemas["Question"];
export type RelationType = Schemas["RelationType"];
export type Skeleton = Schemas["Skeleton"];
export type Kind = Schemas["Kind"];
export type Stage = Schemas["Stage"];
export type LabelProblem = Schemas["LabelProblem"];
export type Submitted = Schemas["Submitted"];

export type Track = Schemas["Track"];
export type Keyframe = Schemas["Keyframe"];
export interface Payloads {
  bbox: Schemas["BBox"];
  polygon: Schemas["Polygon"];
  polyline: Schemas["Polyline"];
  keypoints: Schemas["Keypoints"];
  mask: Schemas["Mask"];
  table: Schemas["Table"];
  cuboid: Schemas["Cuboid"];
  span: Schemas["Span"];
  segment: Schemas["Segment"];
  relation: Schemas["Relation"];
  answer: Schemas["Answer"];
}
/** The kinds that are drawn on a picture. */
export type ShapeKind = "bbox" | "polygon" | "polyline" | "keypoints" | "mask" | "table";

/** All but tables can move through a video as a track, and cuboids through the scans of a drive. */
export type TrackKind = Exclude<ShapeKind, "table"> | "cuboid";

export interface LabelOf<K extends Kind, Data = Payloads[K]> {
  readonly id: string;
  /** An object class, a question or a relation of the label schema. */
  readonly class_id: string;
  readonly kind: K;
  readonly data: Data;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly source: Schemas["Source"];
  readonly confidence: number | null;
  /** A person changed it after a model or an import made it. */
  readonly edited: boolean;
}

/** One label. Never change it in place; give the session a new one. */
export type Label =
  | { [K in TrackKind]: LabelOf<K, Payloads[K] | Track> }[TrackKind]
  | { [K in Exclude<Kind, TrackKind>]: LabelOf<K> }[Exclude<Kind, TrackKind>];

export type Labels = ReadonlyMap<string, Label>;

export function isTrack(data: Label["data"]): data is Track {
  return "keyframes" in data;
}

/**
 * Whether somebody still has to say that a label is right. That is true for whatever came in as a
 * suggestion, from a model, an assistant or a file, and not for finished work brought in. When a
 * model chose none of the options, there is nothing to say.
 */
export const isSuggestion = (label: Label): boolean =>
  label.source === "model" && !label.edited && !isNothing(label);
const isNothing = ({ kind, data }: Label): boolean =>
  kind === "answer" && Array.isArray(data.value) && !data.value.length;

let lastTime = 0;
let counter = 0;

/**
 * A new id (UUIDv7): sorting by id is sorting by time, which is also the order labels lie on
 * top of each other. crypto.randomUUID would need HTTPS, which many own servers do not have.
 */
export function newId(): string {
  const now = Date.now();
  if (now > lastTime) {
    lastTime = now;
    counter = 0;
  } else if (++counter > 0x0fff) {
    // The clock was set back, or so many were made at once.
    lastTime += 1;
    counter = 0;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);
  view.setUint32(0, Math.floor(lastTime / 0x10000));
  view.setUint16(4, lastTime % 0x10000);
  view.setUint16(6, 0x7000 | counter);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
