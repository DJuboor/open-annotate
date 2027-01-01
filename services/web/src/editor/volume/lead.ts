/**
 * From a place in one scan to the same place in another scan of the patient.
 *
 * Both say where their voxels are in the patient, in millimeters to the left, back and up. Where
 * that is not the same for both, because the patient was moved in between, somebody says by how many
 * millimeters it is off: see shift.
 */
import type { Header } from "./copy";
import { type Place, spacingOf } from "./planes";

/** Three rows of a matrix: from column, row and slice here to those of the other scan. */
export type Lead = readonly number[];
/** How many millimeters further left, back and up the same place is in the other scan. */
export type Shift = readonly [number, number, number];

/** From voxels to millimeters. As on the server, the numbers lead to the middle of a voxel. */
function gridOf(header: Header): Lead {
  if (header.matrix) return header.matrix;
  const [x, y, z] = spacingOf(header);
  return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0];
}

const times = (m: Lead, [x, y, z]: Place, w: 0 | 1): [number, number, number] => {
  const row = (r: number) => m[r]! * x + m[r + 1]! * y + m[r + 2]! * z + m[r + 3]! * w;
  return [row(0), row(4), row(8)];
};

/** Where a place is in the other scan. A voxel reaches from its number to the next one. */
export const led = (lead: Lead, place: Place): [number, number, number] => times(lead, place, 1);
/** The same for a step, which has no place. */
export const turned = (lead: Lead, step: Place): [number, number, number] => times(lead, step, 0);

/** From millimeters to voxels. */
function back(m: Lead): Lead {
  const [a, b, c, x, d, e, f, y, g, h, i, z] = m as number[] & { length: 12 };
  const size = a! * (e! * i! - f! * h!) - b! * (d! * i! - f! * g!) + c! * (d! * h! - e! * g!);
  const turn = [
    e! * i! - f! * h!,
    c! * h! - b! * i!,
    b! * f! - c! * e!,
    f! * g! - d! * i!,
    a! * i! - c! * g!,
    c! * d! - a! * f!,
    d! * h! - e! * g!,
    b! * g! - a! * h!,
    a! * e! - b! * d!,
  ].map((n) => n / size);
  const at = (r: number) => -(turn[r]! * x! + turn[r + 1]! * y! + turn[r + 2]! * z!);
  return [0, 3, 6].flatMap((r) => [turn[r]!, turn[r + 1]!, turn[r + 2]!, at(r)]);
}

export function leadOf(here: Header, there: Header, shift: Shift): Lead {
  const [from, to] = [gridOf(here), back(gridOf(there))];
  const column = (step: Place) => turned(to, turned(from, step));
  const [x, y, z] = [column([1, 0, 0]), column([0, 1, 0]), column([0, 0, 1])];
  const [left, behind, up] = led(from, [-0.5, -0.5, -0.5]);
  const start = led(to, [left + shift[0], behind + shift[1], up + shift[2]]);
  return [0, 1, 2].flatMap((r) => [x[r]!, y[r]!, z[r]!, start[r]! + 0.5]);
}

/** How many millimeters a step in a scan is. */
export const inPatient = (header: Header, step: Place): Shift => turned(gridOf(header), step);

/**
 * Where to begin with two scans that do not agree on where things are. Often they nearly do, and
 * then that is kept. Otherwise the middle of one lies on the middle of the other.
 */
export function guessOf(here: Header, there: Header): Shift {
  const middle = (h: Header): Place => [h.width / 2, h.height / 2, h.slices / 2];
  const at = led(leadOf(here, there, [0, 0, 0]), middle(here));
  const size: Place = [there.width, there.height, there.slices];
  if (at.every((n, i) => Math.abs(n / size[i]! - 0.5) < 0.25)) return [0, 0, 0];
  const off = middle(there).map((n, i) => n - at[i]!) as [number, number, number];
  return inPatient(there, off);
}

/** Whether both are cut in the same direction, so that a slice here needs only two there. */
export const isAlong = (lead: Lead, { width, height }: Header): boolean =>
  Math.abs(lead[8]!) * width + Math.abs(lead[9]!) * height < 1.5;
