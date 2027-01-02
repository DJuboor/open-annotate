/** How the canvas sees tracks: the shapes of one frame, and what changing them there means. */
import type { Projection } from "../canvas/board";
import { isShape } from "../canvas/board";
import type { ShapeData } from "../canvas/geometry";
import type { AttributeStore } from "../panels/Attributes";
import { isTrack, type Label, type ObjectClass } from "../types";
import type { Playback } from "./player";
import {
  attributesAt,
  isKeyframe,
  shapeAt,
  trackFrom,
  withAttribute,
  withKeyframe,
} from "./tracks";

type Classes = ReadonlyMap<string, ObjectClass>;

export function atFrame(frame: number, classes: Classes): Projection {
  // Worked out once for each label, so a shape stays the same object as long as it is the same.
  const known = new WeakMap<Label, ShapeData | null>();
  return {
    read(label) {
      if (!isShape(label.kind)) return null;
      // A shape that is not a track is there all the time.
      if (!isTrack(label.data)) return label.data as ShapeData;
      let shape = known.get(label);
      if (shape === undefined) {
        shape = shapeAt(label.data, frame) as ShapeData | null;
        known.set(label, shape);
      }
      return shape;
    },
    write: (label, shape) =>
      isTrack(label.data) ? withKeyframe(label.data, frame, { shape, hidden: false }) : shape,
    fresh: (shape) => trackFrom(frame, shape),
    adopt(label) {
      if (!isTrack(label.data)) return label;
      const own = { ...label.attributes };
      const along: Record<string, unknown> = {};
      for (const { id, per_frame, default: usual } of classes.get(label.class_id)?.attributes ??
        []) {
        if (!per_frame) continue;
        const value = own[id] ?? usual;
        if (value != null) along[id] = value;
        delete own[id];
      }
      const { shape } = label.data.keyframes[0]!;
      return {
        ...label,
        attributes: own,
        data: trackFrom(frame, shape as ShapeData, along),
      } as typeof label;
    },
    between: (label) => isTrack(label.data) && !isKeyframe(label.data, frame),
  };
}

/** Attributes that may change along a track are in its keyframes, all others on the label. */
export function attributesAtFrame(player: Pick<Playback, "at" | "open" | "close">): AttributeStore {
  return {
    read: (label) =>
      isTrack(label.data)
        ? { ...label.attributes, ...attributesAt(label.data, player.at) }
        : label.attributes,
    write(label, attribute, value) {
      if (attribute.per_frame && isTrack(label.data)) {
        const data = withAttribute(player.open(label.data), player.at, attribute.id, value);
        return { ...label, data: player.close(data) } as Label;
      }
      const { [attribute.id]: _, ...rest } = label.attributes;
      const attributes = value === undefined ? rest : { ...rest, [attribute.id]: value };
      return { ...label, attributes } as Label;
    },
    note: (attribute, label) =>
      attribute.per_frame && isTrack(label.data) ? "from this frame on" : null,
  };
}
