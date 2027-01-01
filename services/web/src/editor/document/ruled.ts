/** The lines that are drawn on a page, such as the ones between the rows of a table. */
import { around, type Bounds, type Point } from "../canvas/geometry";
import { at, type Commands, type Matrix, type Ops, times } from "./words";

const THIN = 3; // points; what is filled and thicker is an area
const SHORT = 6; // points; what is shorter is a dot or a tick

// How PDF.js writes the parts of a path: a number, and then so many coordinates.
const [MOVE, LINE, CURVE, BEND, CLOSE] = [0, 1, 2, 3, 4];
const NUMBERS = [2, 2, 6, 4, 0];

/** Finds the straight lines of a page, as boxes without height or without width. */
export function readRuled({ fnArray, argsArray }: Commands, ops: Ops, page: Matrix): Bounds[] {
  const found: Bounds[] = [];
  const strokes = new Set([ops.stroke, ops.closeStroke]);
  const fills = new Set([ops.fill, ops.eoFill]);
  const both = new Set([
    ...[ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke],
  ]);
  const add = (points: Point[]) => {
    const { x0, y0, x1, y1 } = around(points);
    const [wide, high] = [x1 - x0, y1 - y0];
    if (Math.min(wide, high) > THIN || Math.max(wide, high) < SHORT) return;
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    found.push(wide > high ? { x0, x1, y0: y, y1: y } : { x0: x, x1: x, y0, y1 });
  };
  let matrix = page;
  const kept: Matrix[] = [];
  for (let i = 0; i < fnArray.length; i++) {
    const args = (argsArray[i] ?? []) as never[];
    switch (fnArray[i]) {
      case ops.save:
      case ops.beginGroup:
        kept.push(matrix);
        break;
      case ops.restore:
      case ops.endGroup:
      case ops.paintFormXObjectEnd:
      case ops.endAnnotation:
        matrix = kept.pop() ?? matrix;
        break;
      case ops.transform:
        matrix = times(matrix, args);
        break;
      case ops.paintFormXObjectBegin:
        kept.push(matrix);
        if (args[0]) matrix = times(matrix, args[0]);
        break;
      case ops.beginAnnotation:
        kept.push(matrix);
        matrix = times(times(page, args[2]!), args[3]!);
        break;
      case ops.constructPath: {
        const [how, data] = args as unknown as [number, [ArrayLike<number> | null]];
        const drawn = strokes.has(how) || both.has(how);
        if (!data[0] || !(drawn || fills.has(how))) break;
        for (const ring of ringsOf(data[0], matrix)) {
          if (!drawn) add(ring);
          else for (let n = 1; n < ring.length; n++) add([ring[n - 1]!, ring[n]!]);
        }
      }
    }
  }
  return found;
}

/** The parts of a path that consist of straight lines. */
function ringsOf(data: ArrayLike<number>, matrix: Matrix): Point[][] {
  const rings: Point[][] = [];
  let ring: Point[] = [];
  for (let i = 0; i < data.length; ) {
    const what = data[i]!;
    const point = at(matrix, data[i + 1]!, data[i + 2]!);
    if (what === MOVE) {
      ring = [point];
      rings.push(ring);
    } else if (what === LINE) ring.push(point);
    else if (what === CURVE || what === BEND)
      ring = []; // a curve is no line of a table
    else if (what === CLOSE && ring[0]) ring.push(ring[0]);
    i += 1 + (NUMBERS[what] ?? data.length);
  }
  return rings.filter((points) => points.length > 1);
}
