/**
 * From what the model says to a mask. It gives three guesses of 256 by 256 numbers, positive
 * inside the thing, for a part of the picture that is usually much larger.
 */
import type { Bounds, Point } from "../../geometry";
import type { Piece } from "../../mask";

export const SIDE = 256;
const CELLS = SIDE * SIDE;

export interface Prompt {
  /** x and y in the picture, and whether the thing is there. */
  points: readonly (readonly [x: number, y: number, inside: boolean])[];
  box: Bounds | null;
}

/** Cells connected to each other that are all inside, or all outside. */
interface Patch {
  cells: number[];
  inside: boolean;
  atEdge: boolean;
}

function patchesOf(grid: Float32Array): { patches: Patch[]; owner: Int32Array } {
  const owner = new Int32Array(CELLS).fill(-1);
  const patches: Patch[] = [];
  for (let start = 0; start < CELLS; start++) {
    if (owner[start] !== -1) continue;
    const inside = grid[start]! > 0;
    const patch: Patch = { cells: [start], inside, atEdge: false };
    owner[start] = patches.length;
    // The list grows while it is read, until nothing next to it is left.
    for (const cell of patch.cells) {
      const x = cell % SIDE;
      const visit = (next: number) => {
        if (owner[next] !== -1 || grid[next]! > 0 !== inside) return;
        owner[next] = patches.length;
        patch.cells.push(next);
      };
      if (x === 0 || x === SIDE - 1 || cell < SIDE || cell >= CELLS - SIDE) patch.atEdge = true;
      if (x > 0) visit(cell - 1);
      if (x < SIDE - 1) visit(cell + 1);
      if (cell >= SIDE) visit(cell - SIDE);
      if (cell < CELLS - SIDE) visit(cell + SIDE);
    }
    patches.push(patch);
  }
  return { patches, owner };
}

const cellAt = ([x, y]: readonly [number, number, ...unknown[]], region: Bounds): number => {
  const to = (at: number, low: number, high: number) =>
    Math.max(0, Math.min(SIDE - 1, Math.floor(((at - low) / (high - low)) * SIDE)));
  return to(y, region.y0, region.y1) * SIDE + to(x, region.x0, region.x1);
};

/** The model leaves gaps at the sides of a picture. What comes this close to one goes up to it. */
export function closeSides(
  grid: Float32Array,
  { x0, y0, x1, y1 }: Bounds,
  width: number,
  height: number,
): Float32Array {
  const closed = grid.slice();
  const gap = 2;
  for (let i = 0; i < SIDE; i++) {
    const sides: [atSide: boolean, first: number, step: number][] = [
      [x0 <= 0, i * SIDE, 1],
      [x1 >= width, i * SIDE + SIDE - 1, -1],
      [y0 <= 0, i, SIDE],
      [y1 >= height, CELLS - SIDE + i, -SIDE],
    ];
    for (const [atSide, first, step] of sides) {
      const near = closed[first + gap * step]!;
      if (!atSide || near <= 0) continue;
      for (let k = 0; k < gap; k++)
        closed[first + k * step] = Math.max(near, closed[first + k * step]!);
    }
  }
  return closed;
}

/** Fills pinholes, but not where somebody took something away. */
export function fillHoles(grid: Float32Array, prompt: Prompt, region: Bounds): Float32Array {
  const { patches, owner } = patchesOf(grid);
  const largest = Math.max(0, ...patches.filter((p) => p.inside).map((p) => p.cells.length));
  const meant = new Set(prompt.points.filter((p) => !p[2]).map((p) => owner[cellAt(p, region)]));
  const small = Math.min(40, Math.max(8, largest * 0.08));
  const filled = grid.slice();
  patches.forEach(({ cells, inside, atEdge }, i) => {
    if (inside || atEdge || meant.has(i) || cells.length >= small) return;
    for (const cell of cells) filled[cell] = Math.max(1e-3, -grid[cell]!);
  });
  return filled;
}

/**
 * Leaves out parts that are much smaller than the largest one, unless somebody pointed at them.
 * This looks at pixels, because a bridge between cells can be thinner than one.
 */
export function withoutSpecks(pieces: Iterable<Piece>, { points }: Prompt): Piece[] {
  const all = [...pieces];
  const parent = all.map((_, i) => i);
  const rootOf = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root] = parent[parent[root]!]!;
    return root;
  };
  // Pieces come column by column from the top, so the ones that may touch are close together.
  let [left, column] = [0, 0];
  for (const [i, [x, from, to]] of all.entries()) {
    if (x !== all[column]![0]) {
      left = column;
      column = i;
    }
    if (all[left]![0] !== x - 1) continue;
    for (let k = left; k < column && all[k]![1] < to; k++)
      if (all[k]![2] > from) parent[rootOf(k)] = rootOf(i);
  }
  const areas = new Float64Array(all.length);
  const meant = new Set<number>();
  for (const [i, [x, from, to]] of all.entries()) {
    areas[rootOf(i)]! += to - from;
    for (const [px, py, inside] of points)
      if (inside && Math.floor(px) === x && py >= from && py < to) meant.add(rootOf(i));
  }
  const small = areas.reduce((a, b) => Math.max(a, b), 0) * 0.08;
  return all.filter((_, i) => areas[rootOf(i)]! >= small || meant.has(rootOf(i)));
}

/** The middle two of four numbers, joined by a smooth curve that never leaves their range. */
function between(a: number, b: number, c: number, d: number, t: number): number {
  const curve = b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  return Math.max(Math.min(b, c), Math.min(Math.max(b, c), curve));
}

/**
 * The filled pixels of the picture, column by column. Only the places where a column enters or
 * leaves the thing are computed, so a large picture costs little more than a small one.
 */
export function* fill(
  grid: Float32Array,
  region: Bounds,
  width: number,
  height: number,
): Generator<Piece> {
  const cw = (region.x1 - region.x0) / SIDE;
  const ch = (region.y1 - region.y0) / SIDE;
  let [low, high] = [SIDE, -1];
  let [top, bottom] = [SIDE, -1];
  for (let i = 0; i < CELLS; i++) {
    if (grid[i]! <= 0) continue;
    const [x, y] = [i % SIDE, Math.floor(i / SIDE)];
    low = Math.min(low, x);
    high = Math.max(high, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (high < 0) return;
  const inGrid = (i: number) => Math.max(0, Math.min(SIDE - 1, i));
  const column = new Float32Array(SIDE);
  const first = Math.max(0, Math.round(region.x0), Math.floor(region.x0 + (low - 1) * cw));
  const last = Math.min(width, Math.round(region.x1), Math.ceil(region.x0 + (high + 2) * cw));
  const floor = Math.max(0, Math.round(region.y0));
  const ceiling = Math.min(height, Math.round(region.y1));
  for (let x = first; x < last; x++) {
    const u = (x + 0.5 - region.x0) / cw - 0.5;
    const i = Math.floor(u);
    const [a, b, c, d] = [inGrid(i - 1), inGrid(i), inGrid(i + 1), inGrid(i + 2)];
    const from = Math.max(0, top - 2);
    const to = Math.min(SIDE - 1, bottom + 2);
    for (let y = from; y <= to; y++) {
      const row = y * SIDE;
      column[y] = between(grid[row + a]!, grid[row + b]!, grid[row + c]!, grid[row + d]!, u - i);
    }
    let start = column[from]! > 0 ? floor : -1;
    for (let y = from; y < to; y++) {
      const inside = column[y]! > 0;
      if (inside === column[y + 1]! > 0) continue;
      const at = (t: number) =>
        between(
          column[Math.max(from, y - 1)]!,
          column[y]!,
          column[y + 1]!,
          column[Math.min(to, y + 2)]!,
          t,
        );
      let [near, far] = [0, 1];
      for (let step = 0; step < 10; step++) {
        const middle = (near + far) / 2;
        if (at(middle) > 0 === inside) near = middle;
        else far = middle;
      }
      // A pixel counts when its center is inside.
      const edge = region.y0 + (y + 0.5 + near) * ch - 0.5;
      const row = Math.max(floor, Math.min(ceiling, Math.ceil(edge)));
      if (inside) {
        if (start >= 0 && row > start) yield [x, start, row];
        start = -1;
      } else start = row;
    }
    if (start >= 0 && ceiling > start) yield [x, start, ceiling];
  }
}

/**
 * Puts the guesses in order. The first is what somebody most likely means, then comes the next
 * larger one, and after the largest the smallest.
 *
 * For one click the model scores a part, such as a jacket, a little higher than the whole person,
 * but people mean the whole. So the largest guess wins when it is nearly as good, and firm: an
 * outline that hardly moves when the model is asked to be a little more or less sure.
 */
export function rank(
  masks: Float32Array,
  scores: ArrayLike<number>,
  prompt: Prompt,
  region: Bounds,
): Float32Array[] {
  const guesses = Array.from({ length: scores.length }, (_, i) => {
    const grid = masks.subarray(i * CELLS, (i + 1) * CELLS);
    let [area, sure, maybe] = [0, 0, 0];
    for (const value of grid) {
      if (value > 0) area += 1;
      if (value > 1) sure += 1;
      if (value > -1) maybe += 1;
    }
    const wrong = prompt.points.filter((p) => grid[cellAt(p, region)]! > 0 !== p[2]).length;
    return { grid, area, isFirm: sure > maybe * 0.8, score: scores[i]! - wrong };
  }).filter((g) => g.area > 0);
  if (!guesses.length) return [];
  let first = guesses.reduce((a, b) => (b.score > a.score ? b : a));
  if (prompt.points.length === 1 && !prompt.box) {
    const least = first.score - 0.2;
    for (const guess of guesses)
      if (guess.area > first.area && guess.isFirm && guess.score >= least) first = guess;
  }
  const good = guesses
    .filter((g) => g === first || (g.score > -0.5 && (g.score > 0.4 || g.isFirm)))
    .sort((a, b) => a.area - b.area)
    // Two sizes that are almost the same are no choice.
    .filter((g, i, all) => g === first || !all[i + 1] || g.area < all[i + 1]!.area * 0.9);
  const at = good.indexOf(first);
  return [...good.slice(at), ...good.slice(0, at)].map((g) => g.grid);
}

/**
 * Which cells may belong to the same thing: everything that one of the guesses contains. A click
 * there corrects the selection, a click anywhere else starts with another thing.
 */
export function reachOf(guesses: Float32Array[]): Uint8Array {
  const reach = new Uint8Array(CELLS);
  const spread = 2;
  for (const grid of guesses)
    for (let i = 0; i < CELLS; i++) {
      if (grid[i]! <= 0) continue;
      const x = i % SIDE;
      for (let dy = -spread; dy <= spread; dy++)
        for (let dx = Math.max(-spread, -x); dx <= Math.min(spread, SIDE - 1 - x); dx++)
          reach[i + dy * SIDE + dx] = 1; // outside of the array this does nothing
    }
  return reach;
}

export const isIn = (reach: Uint8Array, point: Point, { x0, y0, x1, y1 }: Bounds): boolean =>
  point[0] >= x0 &&
  point[0] <= x1 &&
  point[1] >= y0 &&
  point[1] <= y1 &&
  reach[cellAt(point, { x0, y0, x1, y1 })] === 1;

/** How much of a thing seen from close up is the same as seen from further away, from 0 to 1. */
export function likeness(
  close: Float32Array,
  part: Bounds,
  far: Float32Array,
  region: Bounds,
): number {
  let [both, either] = [0, 0];
  for (let i = 0; i < CELLS; i++) {
    const x = part.x0 + (((i % SIDE) + 0.5) / SIDE) * (part.x1 - part.x0);
    const y = part.y0 + ((Math.floor(i / SIDE) + 0.5) / SIDE) * (part.y1 - part.y0);
    const [a, b] = [close[i]! > 0, far[cellAt([x, y], region)]! > 0];
    if (a && b) both += 1;
    if (a || b) either += 1;
  }
  return either ? both / either : 0;
}

/** Whether a guess has everything somebody clicked, and nothing they took away. */
export const agrees = (grid: Float32Array, { points }: Prompt, region: Bounds): boolean =>
  points.every((p) => grid[cellAt(p, region)]! > 0 === p[2]);

/** Whether a thing goes on beyond a side of the region that is not a side of the picture. */
export function isCutOff(
  grid: Float32Array,
  { x0, y0, x1, y1 }: Bounds,
  width: number,
  height: number,
): boolean {
  for (let i = 0; i < SIDE; i++) {
    if (x0 > 0 && grid[i * SIDE]! > 0) return true;
    if (y0 > 0 && grid[i]! > 0) return true;
    if (x1 < width && grid[i * SIDE + SIDE - 1]! > 0) return true;
    if (y1 < height && grid[CELLS - SIDE + i]! > 0) return true;
  }
  return false;
}
