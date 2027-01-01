/**
 * Where people look on the map, and how that moves.
 *
 * The width of the map is 1 here and its height 1 / aspect, y downwards. A view is what lies in the
 * middle of the window and how many pixels wide the whole map is. All movement goes through here:
 * following a finger at once, rolling on after it lets go, zooming smoothly, flying somewhere.
 * `step` moves on by the time that passed, so nothing here needs a browser.
 */
export type Point = readonly [x: number, y: number];

export interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export interface View {
  readonly x: number;
  readonly y: number;
  /** Pixels for the whole width of the map. */
  readonly scale: number;
}

/** A part of the window, in pixels from its top left. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** What there is to see on a map. */
export interface Content {
  /** The part of the map that it is in. */
  readonly box: Box;
  /** Where on the map something is that no panel may lie over. */
  readonly places: readonly Point[];
  /** Pixels that belong to each of these places, to the side and up and down. */
  readonly reach: Size;
  /** Pixels between them and the edge of the window, or a panel beside them. */
  readonly margin: number;
}

/** Where in the window all of it is shown, and how many pixels wide the whole map is then. */
export interface Fit {
  readonly content: Content;
  readonly room: Rect;
  readonly scale: number;
}

/** Rolling on slows down to a third in this many ms. */
const ROLL = 325;
/** What a zoom or a step with the keys has left to go shrinks to a third in this many ms. */
const CHASE = 70;
/** Some of the map always stays this many pixels inside of the window. */
const KEEP = 60;
/** One thing alone would be shown as close as nothing else, and there is nothing to see in that. */
const CLOSEST_WHOLE = 40_000;
/** How much flying zooms out on the way. */
const ARC = Math.SQRT2;

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

type Motion =
  | { kind: "roll"; vx: number; vy: number }
  | { kind: "chase"; to: View }
  | { kind: "fly"; to: View; path: (share: number) => View; ms: number; from: number | null };

export class Camera {
  view: View = { x: 0.5, y: 0.5, scale: 1 };
  /** Without motion the view is where it should be at once. */
  still = false;
  private size: Size = { width: 1, height: 1 };
  private avoid: readonly Rect[] = [];
  private content: Content;
  /** The part of the window where the content is shown largest and no panel lies over it. */
  private room: Rect = { x: 0, y: 0, width: 1, height: 1 };
  /** Pixels for the whole width of the map when all of the content is shown. */
  private wholeScale = 1;
  private motion: Motion | null = null;
  /** What stays in sight when a panel opens or the window changes, until somebody moves the map. */
  private aim: Box | "all" | null = "all";
  private last: number | null = null;

  /**
   * @param count How many points there are: the more, the closer people can go.
   * @param start Where people look at the map before this one. From there it flies to all of this.
   */
  constructor(
    readonly aspect: number,
    private readonly count: number,
    private readonly start?: { readonly view: View; readonly ms: number },
  ) {
    this.content = everywhere(aspect);
    if (start) this.view = start.view;
  }

  /**
   * The window changed, the panels on it, or what there is to see.
   *
   * @param fitOf Says how all of that is shown. It may ask with `fitting` where there is room.
   */
  resize(size: Size, avoid: readonly Rect[], fitOf = () => this.fitting(this.content)): void {
    const first = this.size.width === 1;
    const isOther = size.width !== this.size.width || size.height !== this.size.height;
    this.size = size;
    this.avoid = avoid;
    const { content, room, scale } = fitOf();
    this.content = content;
    this.room = room;
    this.wholeScale = scale;
    if (first && !this.start && this.aim === "all") this.view = this.whole;
    else if (this.aim === "all") this.flyTo(this.whole, first ? this.start?.ms : undefined);
    else if (this.aim && this.covers(this.aim)) this.flyToBox(this.aim);
    else if (isOther) this.view = this.limited(this.view);
  }

  /**
   * Where in the window all of this can be shown, and how large.
   *
   * @param isFree No panel may be in that part of the window, not even over an empty corner.
   */
  fitting(content: Content, isFree = false): Fit {
    return roomFor(content, this.size, this.avoid, isFree);
  }

  /** Whether no panel lies over any of it. */
  isClear(fit: Fit): boolean {
    return isClear(fit, this.avoid);
  }

  // --- Between the map and the window ----------------------------------------------------------

  toScreen([x, y]: Point): Point {
    const { view, size } = this;
    return [
      (x - view.x) * view.scale + size.width / 2,
      (y - view.y) * view.scale + size.height / 2,
    ];
  }

  toMap([x, y]: Point, view = this.view): Point {
    return [
      view.x + (x - this.size.width / 2) / view.scale,
      view.y + (y - this.size.height / 2) / view.scale,
    ];
  }

  /** What part of the map is in the window, or in the part of it without panels. */
  inSight(free = false): Box {
    const at = free ? this.room : { x: 0, y: 0, ...this.size };
    const [x0, y0] = this.toMap([at.x, at.y]);
    const [x1, y1] = this.toMap([at.x + at.width, at.y + at.height]);
    return { x0, y0, x1, y1 };
  }

  /** Pixels between points and the edge of the window. The ground reaches further than they do. */
  get margin(): number {
    return clamp(this.size.width * 0.045, 28, 54);
  }

  get middle(): Point {
    return [this.room.x + this.room.width / 2, this.room.y + this.room.height / 2];
  }

  // --- Moving ----------------------------------------------------------------------------------

  /** Nobody has moved the map since all of it was shown. */
  get showsAll(): boolean {
    return this.aim === "all";
  }

  get moving(): boolean {
    return this.motion !== null;
  }

  stop(): void {
    this.motion = null;
  }

  /** Moves the map along with a finger. */
  drag(dx: number, dy: number): void {
    this.motion = null;
    this.aim = null;
    this.view = this.limited(shifted(this.view, dx, dy));
  }

  /** Lets go of the map while it moves this fast, in pixels per ms. */
  roll(vx: number, vy: number): void {
    if (!this.still && Math.hypot(vx, vy) > 0.05) this.begin({ kind: "roll", vx, vy });
  }

  /** Zooms at once and keeps a place of the window where it is, for fingers and trackpads. */
  pinch(by: number, at: Point): void {
    this.motion = null;
    this.aim = null;
    this.view = this.zoomed(this.view, by, at);
  }

  /** Zooms smoothly, for buttons, keys and the wheel of a mouse. Several in a row add up. */
  zoom(by: number, at = this.middle): void {
    this.aim = null;
    this.chase(this.zoomed(this.goal, by, at));
  }

  /** Moves smoothly, for keys. */
  nudge(dx: number, dy: number): void {
    this.aim = null;
    this.chase(this.limited(shifted(this.goal, dx, dy)));
  }

  fit(): void {
    this.aim = "all";
    this.flyTo(this.whole);
  }

  /** Flies to where a part of the map fills the room between the panels. */
  flyToBox(box: Box): void {
    this.aim = box;
    // Up close, the ground around the points matters more than filling the window with two of them.
    const closest = Math.max(this.closest / 6, 2.5 * this.wholeScale);
    const { reach } = this.content;
    const margin = Math.max(this.margin, 14 + Math.max(reach.width, reach.height));
    const [across, down] = [box.x1 - box.x0, box.y1 - box.y0];
    const scale = Math.min(
      Math.max(this.room.width - 2 * margin, 40) / Math.max(across, 1e-9),
      Math.max(this.room.height - 2 * margin, 40) / Math.max(down, 1e-9),
      closest,
    );
    this.flyTo(this.limited(this.centered(box, scale)));
  }

  /** Keeps the view when panels open or close. */
  hold(): void {
    this.aim = null;
  }

  /** Whether a panel lies over some of this part of the map. */
  private covers(box: Box): boolean {
    const { x, y, width, height } = this.room;
    const [x0, y0] = this.toScreen([box.x0, box.y0]);
    const [x1, y1] = this.toScreen([box.x1, box.y1]);
    return x0 < x - 1 || y0 < y - 1 || x1 > x + width + 1 || y1 > y + height + 1;
  }

  private get goal(): View {
    return this.motion?.kind === "chase" ? this.motion.to : this.view;
  }

  private chase(to: View): void {
    if (this.still) this.view = to;
    else if (this.motion?.kind === "chase") this.motion.to = to;
    else this.begin({ kind: "chase", to });
  }

  private flyTo(to: View, ms?: number): void {
    if (this.still) {
      this.motion = null;
      this.view = to;
      return;
    }
    const { motion } = this;
    if (motion?.kind === "fly" && isSame(motion.to, to)) return; // it is on its way there
    // It has not left yet, and only where it goes has changed.
    if (motion?.kind === "fly" && motion.from === null) ms ??= motion.ms;
    const { path, length } = flight(this.view, to, this.size.width);
    if (length < 1e-4) this.motion = null;
    else
      this.begin({ kind: "fly", to, path, ms: ms ?? clamp(length * 420, 280, 1100), from: null });
  }

  private begin(motion: Motion): void {
    this.motion = motion;
    this.last = null;
  }

  /** Moves on to a time in ms. Returns whether the view is still moving. */
  step(now: number): boolean {
    const { motion, view } = this;
    if (!motion) return false;
    // The first step counts as one frame, whenever it comes.
    const passed = clamp(now - (this.last ?? now - 16), 0, 64);
    this.last = now;
    if (motion.kind === "roll") {
      const left = Math.exp(-passed / ROLL);
      const way = ROLL * (1 - left);
      this.view = this.limited(shifted(view, motion.vx * way, motion.vy * way));
      motion.vx *= left;
      motion.vy *= left;
      if (Math.hypot(motion.vx, motion.vy) < 0.02) this.motion = null;
    } else if (motion.kind === "chase") {
      this.view = between(view, motion.to, 1 - Math.exp(-passed / CHASE));
      const { x, y, scale } = motion.to;
      const away = Math.hypot(this.view.x - x, this.view.y - y) * scale;
      if (away < 0.2 && Math.abs(Math.log(this.view.scale / scale)) < 0.0005) {
        this.view = motion.to;
        this.motion = null;
      }
    } else {
      motion.from ??= now - passed;
      const share = Math.min(1, (now - motion.from) / motion.ms);
      this.view = motion.path(share < 0.5 ? 4 * share ** 3 : 1 - (2 - 2 * share) ** 3 / 2);
      if (share === 1) this.motion = null;
    }
    return this.motion !== null;
  }

  // --- Limits ----------------------------------------------------------------------------------

  /** The view that shows everything there is to see. */
  get whole(): View {
    return this.centered(this.content.box, this.wholeScale);
  }

  /** At the closest, even points in the middle of a crowd have room for pictures. */
  private get closest(): number {
    return Math.max(clamp(600 * Math.sqrt(this.count), 6000, 200_000), 6 * this.wholeScale);
  }

  private centered(box: Box, scale: number): View {
    const [x, y] = this.middle;
    return {
      scale,
      x: (box.x0 + box.x1) / 2 - (x - this.size.width / 2) / scale,
      y: (box.y0 + box.y1) / 2 - (y - this.size.height / 2) / scale,
    };
  }

  private zoomed(view: View, by: number, at: Point): View {
    const scale = clamp(view.scale * by, this.wholeScale * 0.6, this.closest);
    const [x, y] = this.toMap(at, view);
    return this.limited({
      scale,
      x: x - (at[0] - this.size.width / 2) / scale,
      y: y - (at[1] - this.size.height / 2) / scale,
    });
  }

  private limited(view: View): View {
    const { room, size } = this;
    const { x0, y0, x1, y1 } = this.content.box;
    const scale = clamp(view.scale, this.wholeScale * 0.6, this.closest);
    const inside = (
      at: number,
      [from, to]: Point,
      start: number,
      extent: number,
      middle: number,
    ) => {
      const keep = Math.min(KEEP, extent / 2);
      return clamp(
        at,
        from + (middle - start - extent + keep) / scale,
        to + (middle - start - keep) / scale,
      );
    };
    return {
      scale,
      x: inside(view.x, [x0, x1], room.x, room.width, size.width / 2),
      y: inside(view.y, [y0, y1], room.y, room.height, size.height / 2),
    };
  }
}

const isSame = (a: View, b: View) => a.x === b.x && a.y === b.y && a.scale === b.scale;

const shifted = (view: View, dx: number, dy: number): View => ({
  ...view,
  x: view.x - dx / view.scale,
  y: view.y - dy / view.scale,
});

/** A view on the way to another one, such that the place that both show at the same spot stays there. */
function between(from: View, to: View, share: number): View {
  const scale = from.scale * (to.scale / from.scale) ** share;
  const whole = 1 / from.scale - 1 / to.scale;
  const left = Math.abs(whole * to.scale) > 1e-6 ? (1 / scale - 1 / to.scale) / whole : 1 - share;
  return { scale, x: to.x + (from.x - to.x) * left, y: to.y + (from.y - to.y) * left };
}

/**
 * The shortest way for the eye from one view to another: it zooms out as far as it helps to see
 * where it goes (van Wijk and Nuij, "Smooth and efficient zooming and panning", 2003).
 *
 * @returns The view after a share of the way, and how long the way is.
 */
export function flight(
  from: View,
  to: View,
  width: number,
): { path: (share: number) => View; length: number } {
  const [w0, w1] = [width / from.scale, width / to.scale];
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  const distance = Math.hypot(dx, dy);
  if (distance < 1e-6 * Math.min(w0, w1)) {
    const way = Math.log(w1 / w0);
    return {
      path: (share) => (share === 1 ? to : { ...to, scale: width / (w0 * Math.exp(way * share)) }),
      length: Math.abs(way) / ARC,
    };
  }
  const bend = (w: number, sign: 1 | -1) => {
    const b = (w1 ** 2 - w0 ** 2 + sign * ARC ** 4 * distance ** 2) / (2 * w * ARC ** 2 * distance);
    return -Math.asinh(b);
  };
  const r0 = bend(w0, 1);
  const length = (bend(w1, -1) - r0) / ARC;
  return {
    path: (share) => {
      if (share === 1) return to;
      const r = r0 + ARC * length * share;
      const along = (w0 * (Math.cosh(r0) * Math.tanh(r) - Math.sinh(r0))) / (ARC ** 2 * distance);
      return {
        x: from.x + dx * along,
        y: from.y + dy * along,
        scale: (width * Math.cosh(r)) / (w0 * Math.cosh(r0)),
      };
    },
    length,
  };
}

/** How large all of it is in a part of the window. */
export const scaleIn = (room: Rect, { box, reach, margin }: Content): number =>
  Math.min(
    Math.max(room.width - 2 * (margin + reach.width), 20) / Math.max(box.x1 - box.x0, 1e-9),
    Math.max(room.height - 2 * (margin + reach.height), 20) / Math.max(box.y1 - box.y0, 1e-9),
    CLOSEST_WHOLE,
  );

/** For a map of which nobody has said where on it something is. */
function everywhere(aspect: number): Content {
  const share = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
  return {
    box: { x0: 0, y0: 0, x1: 1, y1: 1 / aspect },
    places: share.flatMap((y) => share.map((x): Point => [x, y / aspect])),
    reach: { width: 0, height: 0 },
    margin: 28,
  };
}

/** A panel this close to something seems to touch it. */
const CLEAR = 9;

function isClear({ content, room, scale }: Fit, avoid: readonly Rect[]): boolean {
  const { box, places, reach } = content;
  const x = room.x + room.width / 2 - ((box.x0 + box.x1) / 2) * scale;
  const y = room.y + room.height / 2 - ((box.y0 + box.y1) / 2) * scale;
  const [w, h] = [reach.width + CLEAR, reach.height + CLEAR];
  return !avoid.some((r) =>
    places.some(([px, py]) => {
      const [sx, sy] = [x + px * scale, y + py * scale];
      return sx > r.x - w && sx < r.x + r.width + w && sy > r.y - h && sy < r.y + r.height + h;
    }),
  );
}

/**
 * The part of the window in which everything is shown largest and nothing lies below a panel, and
 * how large that is. A panel may lie over a corner of the map in which there is nothing.
 */
function roomFor(content: Content, size: Size, avoid: readonly Rect[], isFree: boolean): Fit {
  const { reach, margin } = content;
  const { width, height } = size;
  const edges = (all: readonly number[], most: number) => [
    ...new Set(all.map((n) => clamp(n, 0, most))),
  ];
  const lefts = edges([0, ...avoid.map((r) => r.x + r.width)], width);
  const rights = edges([width, ...avoid.map((r) => r.x)], width);
  const tops = edges([0, ...avoid.map((r) => r.y + r.height)], height);
  const bottoms = edges([height, ...avoid.map((r) => r.y)], height);
  const [least, lowest] = [2 * (margin + reach.width) + 20, 2 * (margin + reach.height) + 20];
  // A panel from edge to edge is where the room ends.
  const walls = avoid.filter(
    (r) => (r.y < 1 && r.y + r.height > height - 1) || (r.x < 1 && r.x + r.width > width - 1),
  );
  const fits = lefts.flatMap((x) =>
    rights.flatMap((right) =>
      tops.flatMap((y) =>
        bottoms.flatMap((bottom): Fit[] => {
          const room = { x, y, width: right - x, height: bottom - y };
          if (room.width < least || room.height < lowest) return [];
          if ((isFree ? avoid : walls).some((r) => shared(r, room) > 0)) return [];
          return [{ content, room, scale: scaleIn(room, content) }];
        }),
      ),
    ),
  );
  const area = ({ room }: Fit) => room.width * room.height;
  fits.sort((a, b) => b.scale - a.scale || area(b) - area(a));
  // Panels that cover nearly everything leave no such part, and then the window has to do.
  const window = { x: 0, y: 0, width, height };
  return (
    fits.find((fit) => isFree || isClear(fit, avoid)) ?? {
      content,
      room: window,
      scale: scaleIn(window, content),
    }
  );
}

/** How many pixels two parts of the window have in common. */
export const shared = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
