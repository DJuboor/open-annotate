/** How the canvas sees the labels of a scan: what is on one slice, and what drawing there means. */
import type { Projection } from "../canvas/board";
import type { ShapeData } from "../canvas/geometry";
import { isTrack, type Keyframe, type ObjectClass, type Track } from "../types";
import { atFrame } from "../video/projection";
import { shapeAt, trackFrom, withKeyframe } from "../video/tracks";
import type { Header } from "./copy";
import { stackOf } from "./cut";
import { diametersOf, lengthOf } from "./measures";
import { isArea, painted, without } from "./stack";

export function onSlice(
  n: number,
  header: Header,
  classes: ReadonlyMap<string, ObjectClass>,
): Projection {
  const count = header.slices;
  const size = [header.width, header.height] as const;
  const inVideo = atFrame(n, classes);
  return {
    ...inVideo,
    write(label, shape) {
      const track = label.data;
      if (!isTrack(track)) return shape;
      if (isArea(shape as Keyframe["shape"]))
        return painted(track, n, shape as Parameters<typeof painted>[2], count, size);
      return withKeyframe(track, n, { shape, hidden: false });
    },
    /** What somebody draws is on this slice only, until they draw it on another one. */
    fresh: (shape) => ({ ...trackFrom(n, shape), end_frame: n }),
    adopt(label) {
      const made = inVideo.adopt!(label);
      return { ...made, data: { ...(made.data as Track), end_frame: n } } as typeof label;
    },
    between: (label) =>
      isTrack(label.data) &&
      !("points" in label.data.keyframes[0]!.shape) &&
      (stackOf(label.data, count).get(n)?.computed != null || !!inVideo.between!(label)),
    goesOn: (label) => isTrack(label.data) && !shapeAt(label.data, n),
    gone: (label) => (isTrack(label.data) ? without(label.data, n, count) : null),
    note: (kind, shape, id) => noteOf(kind, shape, header, classes.get(id)),
  };
}

/** What stands beside the name of a shape: how long a line is, or two diameters. */
export function noteOf(
  kind: string,
  shape: ShapeData,
  header: Header,
  owner: ObjectClass | undefined,
): string {
  if (kind === "polyline") return lengthOf(shape as Parameters<typeof lengthOf>[0], header);
  if (kind !== "keypoints" || !owner?.skeleton) return "";
  return diametersOf(shape as Parameters<typeof diametersOf>[0], header, owner.skeleton);
}
