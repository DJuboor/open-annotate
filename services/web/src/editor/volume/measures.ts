/** How large things are, in millimeters where the file says how far its pixels are apart. */
import { plural } from "@/lib/format";
import { areaOfRing } from "../canvas/geometry";
import { measure } from "../canvas/mask";
import { isTrack, type Keyframe, type Label, type ObjectClass, type Payloads } from "../types";
import type { Header } from "./copy";
import { spacingOf } from "./planes";
import { slicesOf } from "./stack";

type Shape = Keyframe["shape"];
const areas = new WeakMap<object, number>();

/** The pixels inside a mask or an outline. */
function pixelsIn(shape: Shape): number {
  let area = areas.get(shape);
  if (area === undefined) {
    if ("counts" in shape) area = measure(shape).area;
    else if ("rings" in shape) {
      const [outer = 0, ...holes] = shape.rings
        .map((r) => areaOfRing(r as [number, number][]))
        .sort((a, b) => b - a);
      area = holes.reduce((sum, hole) => sum - hole, outer);
    } else area = 0;
    areas.set(shape, area);
  }
  return area;
}

const digits = (value: number): string =>
  value.toLocaleString("en-US", {
    maximumFractionDigits: value >= 100 ? 0 : value >= 10 ? 1 : 2,
  });

/** How long a line is: "42.5 mm". */
export function lengthOf({ points }: Payloads["polyline"], header: Header): string {
  const [x, y] = spacingOf(header);
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1]!, points[i]!];
    length += Math.hypot((b[0] - a[0]) * x, (b[1] - a[1]) * y);
  }
  return `${digits(length)} ${header.spacing ? "mm" : "px"}`;
}

/** The lengths of two diameters: "42.5 × 31 mm". While the second one is missing, only the first. */
export function diametersOf(
  { points }: Payloads["keypoints"],
  header: Header,
  skeleton: ObjectClass["skeleton"],
): string {
  const edges = skeleton?.edges ?? [];
  // Two lines that share no point are measured. Other skeletons are bodies and hands.
  if (edges.length !== 2 || new Set(edges.flat()).size !== 4) return "";
  const [x, y] = spacingOf(header);
  const lengths = edges.flatMap(([from, to]) => {
    const [a, b] = [points[from], points[to]];
    return a && b ? [digits(Math.hypot((b[0] - a[0]) * x, (b[1] - a[1]) * y))] : [];
  });
  return lengths.length ? `${lengths.join(" × ")} ${header.spacing ? "mm" : "px"}` : "";
}

/** The size of a shape on one slice: "12.4 cm²", "31 × 20 mm". */
export function sizeOfShape(
  shape: Shape,
  header: Header,
  skeleton?: ObjectClass["skeleton"],
): string {
  const [x, y] = spacingOf(header);
  if ("w" in shape) {
    const [w, h] = [(shape.w ?? 0) * x, (shape.h ?? 0) * y];
    return `${digits(w)} × ${digits(h)} ${header.spacing ? "mm" : "px"}`;
  }
  if ("points" in shape)
    return Array.isArray(shape.points)
      ? lengthOf(shape as Payloads["polyline"], header)
      : diametersOf(shape as Payloads["keypoints"], header, skeleton) ||
          plural(Object.keys(shape.points).length, "point");
  if (!("counts" in shape || "rings" in shape)) return "";
  const area = pixelsIn(shape) * x * y;
  if (!header.spacing) return `${digits(area)} px`;
  return area < 100 ? `${digits(area)} mm²` : `${digits(area / 100)} cm²`;
}

/** What a label fills in all slices together, in milliliters. Null for shapes without an inside. */
export function volumeOf(label: Label, header: Header): number | null {
  if (!isTrack(label.data) || !header.spacing || header.slices < 2) return null;
  const [x, y, z] = spacingOf(header);
  let pixels = 0;
  for (const { shape } of slicesOf(label.data, header.slices).values()) {
    if (!("counts" in shape || "rings" in shape)) return null;
    pixels += pixelsIn(shape);
  }
  return (pixels * x * y * z) / 1000;
}

/** What tells a label from the others in the list. */
export function sizeOfLabel(
  label: Label,
  header: Header,
  classes: ReadonlyMap<string, ObjectClass>,
): string {
  const skeleton = classes.get(label.class_id)?.skeleton;
  if (!isTrack(label.data))
    return "class_id" in label && label.kind !== "answer" && label.kind !== "relation"
      ? sizeOfShape(label.data as Shape, header, skeleton)
      : "";
  const volume = volumeOf(label, header);
  if (volume !== null) return milliliters(volume);
  return sizeOfShape(label.data.keyframes[0]!.shape, header, skeleton);
}

export const milliliters = (volume: number): string => `${digits(volume)} ml`;
