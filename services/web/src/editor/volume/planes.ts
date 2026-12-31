/**
 * The three directions in which a scan is looked at. The slices of the file are one. The others go
 * through all slices, along a row or along a column of them, and are turned the way radiologists
 * know them: head or front up, the right side of the patient or the front at the left.
 */
import type { Header } from "./copy";

/** A place in a scan: column, row and slice. A voxel reaches from its number to the next one. */
export type Place = readonly [x: number, y: number, z: number];

export type PlaneName = "slices" | "rows" | "columns";

/** One direction of a plane on the screen. */
interface Side {
  /** Which of column, row and slice changes along it. */
  axis: 0 | 1 | 2;
  /** The highest number is at the left or at the top. */
  flipped: boolean;
  /** What is at its beginning and at its end: "R" and "L". */
  letters: [string, string] | null;
}

export interface Plane {
  name: PlaneName;
  /** Coronal, sagittal or axial, where the file says how the patient lay. */
  title: string;
  across: Side;
  down: Side;
  /** Which of column, row and slice is the same everywhere in it. */
  fixed: 0 | 1 | 2;
  /** Its size in voxels, and how much higher than wide each of them is. */
  width: number;
  height: number;
  tall: number;
}

const OPPOSITE: Record<string, string> = { R: "L", L: "R", A: "P", P: "A", S: "I", I: "S" };
const TITLES: Record<string, string> = { S: "Axial", I: "Axial", A: "Coronal", P: "Coronal" };
/** What goes to the left or to the top, and what is rather down than across. */
const FIRST = { across: "RA", down: "SA" };
const UPRIGHT = "RLAPSI";

export const spacingOf = ({ spacing }: Header): Place => [
  spacing?.[0] || 1,
  spacing?.[1] || spacing?.[0] || 1,
  spacing?.[2] || spacing?.[0] || 1,
];

/** What is at the first and at the last column, row and slice. */
function endsOf({ letters }: Header): ([string, string] | null)[] {
  if (!letters) return [null, null, null];
  const { left, right, top, bottom, first, last } = letters;
  return [
    [left, right],
    [top, bottom],
    [first || (OPPOSITE[last] ?? ""), last || (OPPOSITE[first] ?? "")],
  ];
}

/** What people call a plane, from what lies before and behind it. */
const titleOf = (ends: [string, string] | null | undefined, otherwise: string): string =>
  ends ? (TITLES[ends[0][0]!] ?? "Sagittal") : otherwise;

export function planeOf(header: Header, name: PlaneName): Plane {
  const size: Place = [header.width, header.height, header.slices];
  const spacing = spacingOf(header);
  const ends = endsOf(header);
  const make = (across: Side, down: Side, fixed: 0 | 1 | 2, title: string): Plane => ({
    name,
    title,
    across,
    down,
    fixed,
    width: size[across.axis],
    height: size[down.axis],
    tall: spacing[down.axis] / spacing[across.axis],
  });
  if (name === "slices") {
    const plain = (axis: 0 | 1): Side => ({ axis, flipped: false, letters: ends[axis]! });
    return make(plain(0), plain(1), 2, titleOf(ends[2], "Slices"));
  }
  const inSlice = name === "rows" ? 0 : 1;
  const fixed = name === "rows" ? 1 : 0;
  const rank = (axis: 0 | 1 | 2) => UPRIGHT.indexOf(ends[axis]?.[0][0] ?? "R");
  // Without letters the slices go down.
  const [across, down] = rank(2) >= rank(inSlice) ? [inSlice, 2] : [2, inSlice];
  const side = (axis: 0 | 1 | 2, first: string): Side => {
    const letters = ends[axis] ?? null;
    const flipped = !!letters && !first.includes(letters[0][0]!) && first.includes(letters[1][0]!);
    return {
      axis,
      flipped,
      letters: letters && (flipped ? [letters[1], letters[0]] : letters),
    };
  };
  return make(
    side(across as 0 | 1 | 2, FIRST.across),
    side(down as 0 | 1 | 2, FIRST.down),
    fixed,
    titleOf(ends[fixed], name === "rows" ? "Along the rows" : "Along the columns"),
  );
}

/** The place of a point in a plane, at the depth where somebody is. */
export function placeIn(plane: Plane, [x, y]: readonly [number, number], at: Place): Place {
  const place: [number, number, number] = [...at];
  place[plane.across.axis] = plane.across.flipped ? plane.width - x : x;
  place[plane.down.axis] = plane.down.flipped ? plane.height - y : y;
  return place;
}

/** Where a place is in a plane. */
export const pointIn = ({ across, down, width, height }: Plane, at: Place): [number, number] => [
  across.flipped ? width - at[across.axis] : at[across.axis],
  down.flipped ? height - at[down.axis] : at[down.axis],
];
