/**
 * Which points of a map are pictures or cards from close by, how large those are, and where.
 *
 * All of it follows from the points, the window and how close people are, and not from the way they
 * came, so the same view always looks the same. Pictures grow with the map as long as they are
 * neither at their smallest nor at their largest, and then they do not move against each other.
 */
import {
  type Box,
  type Camera,
  type Content,
  type Fit,
  type Point,
  type Size,
  scaleIn,
} from "./camera";
import type { Finder } from "./find";
import { spreadOut, type Thing } from "./places";

/** What the pictures of a map can look like in a window. */
export interface Format {
  /** Pixels of the window that things may lie on, about. */
  readonly free: number;
  readonly least: Size;
  readonly most: Size;
  /** How many times `free` the things in sight may be, for them to be there. */
  readonly crowd: number;
}

/** Without panels, about this much of a window is left. */
const FREE = 0.7;
const NARROW = 600;
const square = (side: number): Size => ({ width: side, height: side });

/** Pictures have to be recognized. When half of the ground is below them, there is no map left. */
export const picturesIn = ({ width, height }: Size): Format => ({
  free: width * height * FREE,
  least: square(width < NARROW ? 22 : 26),
  most: square(width < NARROW ? 76 : 90),
  crowd: 0.5,
});

/** Cards have to be read, so all are of one size, and those without room stay points. */
export function cardsIn({ width, height }: Size): Format {
  const card = width < NARROW ? { width: 116, height: 53 } : { width: 150, height: 55 };
  return { free: width * height * FREE, least: card, most: card, crowd: 1.6 };
}

/** The share of the free room that pictures cover when they are neither too small nor too large. */
const COVERED = 1 / 3;
/** A handful of pictures may be this much larger than the largest of many. */
const FEW_LARGER = 1.5;
/** More than these at once are a wall, which has its own page. */
const MOST = 380;
/** Up to this many are all placed at once. Of more, only those around what is in sight. */
const ALL = 1200;
/** Pixels between them and the edge of the window, or a panel beside them. */
const MARGIN = 18;
/** Between things, compared with their size. */
const GAP = 1.12;
/** Places are worked out for sizes that differ by this much, and not for every step of a zoom. */
const STEP = 1.08;
/** Parts of the map that are worked out together, compared with the width of a thing. */
const TILE = 6;

export class Gallery {
  /** Pixels that a picture is wide for each one that the whole map is. */
  private perScale = 0;
  private most: number;
  /** Where on the map they may be: nobody is pushed out of the window or below a panel. */
  private within: Box | undefined;
  private readonly box: Box;
  /** All points when there are few, or the middles of the squares in which there are some. */
  private readonly spots: readonly Point[];
  private last = new Map<string, Map<number, Point>>();

  /**
   * @param count How many points there are to show.
   * @param inBox Those in a part of the map.
   * @param first Those that get their place before the others.
   */
  constructor(
    private readonly finder: Finder,
    readonly count: number,
    readonly inBox: (box: Box) => number[],
    private readonly first: (n: number) => boolean,
    private readonly format: Format,
  ) {
    this.most = format.most.width;
    const { box, spots, side } = survey(finder, inBox(EVERYWHERE));
    this.box = box;
    this.spots = spots;
    // In a large map, a picture is as wide as the room that a point has where there are any.
    this.perScale = side * Math.sqrt(COVERED);
  }

  /** Whether so many can be there at once. */
  fits(count: number): boolean {
    const { least, free, crowd } = this.format;
    return count <= MOST && count * least.width * least.height <= free * crowd;
  }

  /** How the camera shows all of it. */
  whole(camera: Camera): Fit {
    const { box, count } = this;
    const { margin } = camera;
    const content: Content = { box, places: this.spots, reach: square(4), margin };
    if (!count || !this.fits(count)) return camera.fitting(content);
    // Panels must not lie over the pictures, and where those are depends on the room for them.
    const first = { ...content, margin: MARGIN };
    const tries = [camera.fitting(first), camera.fitting(first, true)];
    let best: Fit | undefined;
    for (let round = 0; round < 5 && tries.length; round++) {
      const fit = this.fill(tries.shift()!);
      const isClear = camera.isClear(fit);
      if (isClear && round === 0) return fit;
      if (isClear && fit.scale > (best?.scale ?? 0)) best = fit;
      if (!isClear) tries.push(camera.fitting(fit.content));
    }
    return this.fill(best ?? camera.fitting(content));
  }

  /** Lays the pictures out in a part of the window, as large as its size and their number allow. */
  private fill({ content, room }: Fit): Fit {
    const { least, most } = this.format;
    const largest = least.width < most.width ? most.width * FEW_LARGER : most.width;
    const width = Math.sqrt((room.width * room.height * COVERED) / this.count);
    const target = Math.max(least.width, Math.min(largest, width));
    const reach = { width: target / 2, height: (target * most.height) / most.width / 2 };
    const scale = scaleIn(room, { ...content, reach });
    this.most = Math.max(most.width, target);
    this.perScale = target / scale;
    const { x0, y0, x1, y1 } = this.box;
    const across = Math.max(x1 - x0, (room.width - 2 * (MARGIN + reach.width)) / scale) / 2;
    const down = Math.max(y1 - y0, (room.height - 2 * (MARGIN + reach.height)) / scale) / 2;
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    this.within = { x0: x - across, y0: y - down, x1: x + across, y1: y + down };
    this.last.clear();
    const placed = this.placesAt(scale, EVERYWHERE);
    const places = this.inBox(EVERYWHERE).map((n) => placed.get(n) ?? this.finder.at(n));
    return { content: { box: this.box, places, reach, margin: MARGIN }, room, scale };
  }

  /** How large a picture is when the whole map is so many pixels wide. */
  sizeAt(scale: number): Size {
    const { least, most } = this.format;
    // Where all of them are there from the start, they get smaller with the map as well.
    const smallest = this.fits(this.count) ? 0 : least.width;
    const width = Math.max(smallest, Math.min(this.most, this.perScale * scale));
    return { width, height: (width * most.height) / most.width };
  }

  /** Where the pictures around a part of the map are. Points without one have no room for it. */
  placesAt(scale: number, sight: Box): ReadonlyMap<number, Point> {
    const size = this.sizeAt(scale);
    const step = Math.ceil(Math.log((size.width * GAP) / scale) / Math.log(STEP) - 1e-6);
    const width = STEP ** step;
    const tile = TILE * width;
    // Pictures push each other, so those outside of the window count too, up to some way from it.
    const tiles =
      this.count <= ALL
        ? null
        : ([sight.x0 - tile / 2, sight.y0 - tile / 2, sight.x1 + tile / 2, sight.y1 + tile / 2].map(
            (at, i) => (i < 2 ? Math.floor(at / tile) : Math.ceil(at / tile)),
          ) as [number, number, number, number]);
    const key = `${step} ${tiles}`;
    let places = this.last.get(key);
    if (!places) {
      const [x0, y0, x1, y1] = tiles?.map((at) => at * tile) ?? [];
      const there = this.inBox(tiles ? { x0: x0!, y0: y0!, x1: x1!, y1: y1! } : EVERYWHERE);
      const things = there.map((n): Thing => ({ n, at: this.finder.at(n), first: this.first(n) }));
      places = spreadOut(things, width, (width * size.height) / size.width, this.within);
      if (this.last.size > 7) this.last.delete(this.last.keys().next().value!);
      this.last.set(key, places);
    }
    return places;
  }
}

const EVERYWHERE: Box = { x0: -1, y0: -1, x1: 2, y1: 1e6 };

/** The smallest box with all of these points. */
export function around(points: Iterable<number>, { at }: { at: (n: number) => Point }): Box {
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const n of points) {
    const [x, y] = at(n);
    box.x0 = Math.min(box.x0, x);
    box.y0 = Math.min(box.y0, y);
    box.x1 = Math.max(box.x1, x);
    box.y1 = Math.max(box.y1, y);
  }
  return box.x0 <= box.x1 ? box : { x0: 0, y0: 0, x1: 1, y1: 1 };
}

/** Where points are, and how wide the square is that each has for itself. */
function survey(finder: Finder, points: readonly number[]) {
  const box = around(points, finder);
  const [width, height] = [box.x1 - box.x0, box.y1 - box.y0];
  const cells = Math.max(4, Math.min(1024, points.length / 4));
  const side = Math.max(Math.sqrt((width * height) / cells), 1e-9);
  const taken = new Set<number>();
  for (const n of points) {
    const [x, y] = finder.at(n);
    taken.add(Math.floor((y - box.y0) / side) * 65536 + Math.floor((x - box.x0) / side));
  }
  const middles = [...taken].map((cell): Point => {
    const [column, row] = [cell % 65536, Math.floor(cell / 65536)];
    return [box.x0 + (column + 0.5) * side, box.y0 + (row + 0.5) * side];
  });
  return {
    box,
    spots: points.length <= ALL ? points.map((n) => finder.at(n)) : middles,
    side: side * Math.sqrt(taken.size / Math.max(points.length, 1)),
  };
}
