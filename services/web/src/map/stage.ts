/**
 * The map in the page: joins the camera, the renderer, the pointer and what lies on top of the
 * points. MapCanvas.tsx hands it what to show.
 *
 * One canvas has the ground and the points. The one above it has pictures, names and the outline
 * somebody draws. Marks are buttons, so that the keyboard and screen readers reach them. All of
 * them move in the same frame, and nothing is drawn while nothing changes.
 */
import { type Bits, countBits, has, listBits } from "./bits";
import { type Box, Camera, type Point, type Rect, type Size } from "./camera";
import { type Colors, readColors, resolveColors } from "./colors";
import { Finder, type MapPoints } from "./find";
import { around, cardsIn, Gallery, picturesIn } from "./gallery";
import { Gestures, type GestureTarget, type How, type Tool } from "./gestures";
import { type LookOf, Pictures, type Placed, writeCard } from "./pictures";
import { chooseMarks, offsetOf, placeNames, pushApart } from "./places";
import { along, Renderer, type Sets } from "./renderer";

export interface MapName {
  /** From 0 to 1 over the whole width and the whole height, y downwards. */
  readonly x: number;
  readonly y: number;
  readonly text: string;
  /** How important it is, such as the number of points it names. */
  readonly size: number;
}

export interface MapMark {
  readonly id: string;
  /** Written into it. The list beside the map has the same numbers. */
  readonly number: number;
  /** From 0 to 1 over the whole width and the whole height, y downwards. */
  readonly x: number;
  readonly y: number;
  /** What it marks, for the tooltip and to be read aloud. */
  readonly label: string;
  readonly state: "open" | "current" | "done";
}

/** Where in the window something is, and how many pixels it reaches to each side. */
export interface Spot {
  readonly x: number;
  readonly y: number;
  readonly reach: number;
}

export interface StageEvents {
  onHover(n: number | null, at: Spot): void;
  onPick(n: number | null): void;
  onDraw(bits: Bits, how: How): void;
  onNeedPictures(points: number[]): void;
  lookOf: LookOf;
}

/** Without a change for this many ms, the view is at rest. */
const REST = 110;
const BLEND = 700;
/** The names of another map appear after this share of the way. */
const NAMED = 0.8;
const NAME_FADE = 140;
const OUTLINE_FADE = 260;
/**
 * So much more may be in sight while the map moves before pictures turn into points again, so that
 * none flicker. Where it comes to rest, the same view always looks the same.
 */
const SLACK = 0.8;
/** A window this much higher than wide shows a wide map on its side. */
const PORTRAIT = 1.25;
const MARK_ROOM = 33;
const FEW = 2000;

interface NameNow {
  readonly name: MapName;
  side: number | null;
  /** From its place, on the way to its side. */
  offset: Point;
  alpha: number;
}

export class Stage implements GestureTarget {
  camera = new Camera(1, 0);
  outline: Point[] | null = null;
  tool: Tool = "move";

  private readonly renderer: Renderer;
  private readonly over: CanvasRenderingContext2D;
  private readonly gestures: Gestures;
  private readonly pictures: Pictures;
  private readonly stop = new AbortController();
  private readonly sizes: ResizeObserver;
  private readonly themes: MutationObserver;

  /** As the page gave them, and as they are shown: a wide map stands on its side on a phone. */
  private given: MapPoints = { count: 0, places: new Uint16Array(), aspect: 1 };
  private points = this.given;
  private finder = new Finder(this.points);
  private sets: Sets = { shown: null, bright: null, marked: null, selected: null };
  /** The bright points, while they are so few that all of them could be pictures. */
  private few: number[] | null = null;
  private palette: readonly string[] = [];
  private colors!: Colors;
  private avoid: readonly Rect[] = [];
  private names: NameNow[] = [];
  private marks: readonly MapMark[] = [];
  private size: Size = { width: 0, height: 0 };

  /** The person asked for less motion. */
  private still = false;
  private frame = 0;
  private last = 0;
  private seen = this.camera.view;
  private movedAt = 0;
  private resting = false;
  private blendFrom: number | null = null;
  /** The share of the time that has passed since then. */
  private share = 1;
  /** The points come from another map. */
  private crosses = false;
  /** The names of that map, which fade where they are. */
  private parting: { text: string; at: Point; alpha: number }[] = [];
  /** The points that can be pictures: all, and those that have not stepped back. */
  private all!: Gallery;
  private bright: Gallery | null = null;
  /** Those of which some are there now. */
  private showing: Gallery | null = null;
  /** How much larger pictures still are than they should be, after others took their place. */
  private grown = 1;
  private cards = false;
  private codes: Uint8Array<ArrayBuffer> = new Uint8Array();
  private frames: (string | null)[] = [];
  private loadedAt = 0;
  private fading: { outline: Point[]; from: number } | null = null;
  private pointer: Point | null = null;
  private hovered: number | null = null;
  /** Somebody moves the map with the keys, so what they pick is what is in the middle. */
  private byKeys = false;
  private font = "";
  private readonly widths = new Map<string, number>();

  /**
   * @param host Takes the pointer and the focus.
   * @param layers Where the canvases go.
   * @param markHost Has a button for every mark, in the same order.
   * @throws When the browser has no WebGL2.
   */
  constructor(
    private readonly host: HTMLElement,
    layers: HTMLElement,
    private readonly markHost: HTMLElement,
    private readonly events: StageEvents,
  ) {
    const canvases = [0, 1].map(() => {
      const canvas = document.createElement("canvas");
      canvas.ariaHidden = "true";
      canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
      return canvas;
    });
    this.renderer = new Renderer(canvases[0]!);
    layers.replaceChildren(...canvases);
    this.renderer.onRestored = this.redraw;
    this.over = canvases[1]!.getContext("2d")!;
    this.pictures = new Pictures(
      (n) => events.lookOf(n),
      (points) => events.onNeedPictures(points),
      this.redraw,
    );
    const on = { signal: this.stop.signal };
    this.gestures = new Gestures(host, this, this.stop.signal);
    // The browser scrolls to a button that gets the focus, which would tear the map from its marks.
    host.addEventListener("scroll", () => host.scrollTo(0, 0), on);
    // Whoever comes here with the keys sees what Enter would open before they move anything.
    host.addEventListener("focus", () => this.setByKeys(host.matches(":focus-visible")), on);
    host.addEventListener("blur", () => this.setByKeys(false), on);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    motion.addEventListener("change", () => this.setStill(motion.matches), on);
    this.setStill(motion.matches);
    this.themes = new MutationObserver(this.readTheme);
    this.themes.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    this.readTheme();
    document.fonts.ready.then(() => {
      this.widths.clear();
      if (this.cards) this.pictures.forget();
      this.redraw();
    });
    this.sizes = new ResizeObserver(this.measure);
    this.sizes.observe(host);
    this.measure();
  }

  destroy(): void {
    this.stop.abort();
    this.sizes.disconnect();
    this.themes.disconnect();
    cancelAnimationFrame(this.frame);
    this.frame = -1;
    this.pictures.destroy();
    this.renderer.destroy();
  }

  // --- What is shown ---------------------------------------------------------------------------

  setPoints(given: MapPoints): void {
    const { crossed } = given;
    const origins = crossed?.from === this.given ? crossed.origins : null;
    const other = given.count !== this.given.count || given.aspect !== this.given.aspect;
    if (origins) this.leave(origins);
    else if (other) this.pictures.forget();
    this.given = given;
    this.layOut(other || !!origins, origins);
  }

  /** The map that is there now makes room for another one with some of the same items. */
  private leave(origins: Int32Array): void {
    this.pictures.cross(origins);
    this.parting = this.names.flatMap(({ name, offset, alpha }) => {
      const [x, y] = this.toScreen(this.onMap(name));
      const at = this.camera.toMap([x + offset[0], y + offset[1]]);
      return alpha > 0 ? [{ text: name.text, at, alpha }] : [];
    });
    this.names = [];
    this.sets = { shown: null, bright: null, marked: null, selected: null };
    this.few = null;
    this.bright = null;
    if (this.hovered !== null) this.events.onHover(null, { x: 0, y: 0, reach: 0 });
    this.hovered = null;
  }

  /** Puts the points where they belong in a window of this shape. */
  private layOut(other: boolean, origins: Int32Array | null = null): void {
    const { given } = this;
    const { view } = this.camera;
    this.points = this.isPortrait ? turned(given) : given;
    this.renderer.setPoints(this.points, origins, this.share);
    if (other) {
      const start = origins ? { view, ms: BLEND } : undefined;
      this.camera = new Camera(this.points.aspect, given.count, start);
      this.camera.still = this.still;
    }
    this.blendFrom = this.renderer.canBlend && !this.still ? Number.POSITIVE_INFINITY : null;
    this.share = this.blendFrom === null ? 1 : 0;
    this.crosses = origins !== null && !this.still;
    this.finder = new Finder(this.points, this.sets.shown);
    this.gather();
  }

  private get isPortrait(): boolean {
    return this.given.aspect > 1 && this.size.height > this.size.width * PORTRAIT;
  }

  /** From the place that the page knows, 0 to 1 each way, to the one on the map as it is shown. */
  private onMap({ x, y }: { x: number; y: number }): Point {
    const { points, given } = this;
    return points === given ? [x, y / points.aspect] : [y, x / points.aspect];
  }

  /** Call it after setPoints when the number of points is another one. */
  setSets(sets: Sets): void {
    const before = this.sets;
    this.sets = sets;
    if (sets.bright !== before.bright) {
      const isFew = sets.bright !== null && countBits(sets.bright) <= FEW;
      this.few = isFew ? [...listBits(sets.bright!)] : null;
    }
    this.renderer.setSets(sets);
    if (sets.shown !== before.shown) this.finder = new Finder(this.points, sets.shown);
    if (sets.shown !== before.shown || sets.marked !== before.marked) this.gather();
    else if (sets.bright !== before.bright) this.gatherBright();
    if (before.shown && sets.shown !== before.shown && this.isNothingInSight()) {
      this.camera.fit();
      this.look();
    }
    this.redraw();
  }

  /** Whether everything is elsewhere, as after somebody deleted the group they looked at. */
  private isNothingInSight(): boolean {
    const { finder, camera } = this;
    return finder.count > 0 && !camera.moving && !finder.inBox(camera.inSight(true)).length;
  }

  /** Finds out which points can be pictures, and what there is to see. */
  private gather(): void {
    if (!this.size.width) return;
    const { finder } = this;
    this.all = this.galleryOf(finder.count, (box) => finder.inBox(box));
    this.showing &&= this.all;
    this.look(true);
    this.gatherBright();
  }

  private gatherBright(): void {
    if (!this.size.width) return;
    const { finder, few } = this;
    const { bright } = this.sets;
    const wasBright = this.showing !== null && this.showing !== this.all;
    this.bright = null;
    if (bright) {
      const isIn = (n: number, { x0, y0, x1, y1 }: Box) => {
        const [x, y] = finder.at(n);
        return x >= x0 && x <= x1 && y >= y0 && y <= y1;
      };
      this.bright = this.galleryOf(countBits(bright), (box) =>
        few ? few.filter((n) => isIn(n, box)) : finder.inBox(box).filter((n) => has(bright, n)),
      );
      this.bright.whole(this.camera);
    }
    if (wasBright) this.showing = this.bright;
  }

  private galleryOf(count: number, inBox: (box: Box) => number[]): Gallery {
    const { marked } = this.sets;
    const format = (this.cards ? cardsIn : picturesIn)(this.size);
    const isFirst = (n: number) => marked !== null && has(marked, n);
    return new Gallery(this.finder, count, inBox, isFirst, format);
  }

  /**
   * Keeps what there is to see clear of the panels, as long as nobody has moved the map.
   *
   * @param isNew There is something else to see than before.
   */
  private look(isNew = false): void {
    if (!this.size.width) return;
    const { camera } = this;
    const changes = isNew || camera.showsAll;
    camera.resize(this.size, this.avoid, changes ? () => this.all.whole(camera) : undefined);
    this.redraw();
  }

  setCodes(codes: Uint8Array<ArrayBuffer>): void {
    this.codes = codes;
    this.renderer.setCodes(codes);
    this.redraw();
  }

  /** Whether points are cards of their first words from close by, and not pictures. */
  setCards(cards: boolean): void {
    if (cards === this.cards) return;
    this.cards = cards;
    this.pictures.forget();
    this.gather();
  }

  setPalette(palette: readonly string[]): void {
    this.palette = palette;
    // Points without a color of their own have no frame either.
    this.frames = resolveColors(this.host, palette).map((color, i) =>
      palette[i] === "var(--map-point)" ? null : color,
    );
    this.renderer.setColors(this.colors, resolveColors(this.host, palette));
    this.redraw();
  }

  setNames(names: readonly MapName[]): void {
    const place = ({ x, y }: MapName) => `${x} ${y}`;
    const before = new Map(this.names.map((now) => [place(now.name), now]));
    this.names = names.map((name) => ({
      side: null,
      offset: [0, 0],
      alpha: 0,
      ...before.get(place(name)),
      name,
    }));
    this.redraw();
  }

  setMarks(marks: readonly MapMark[]): void {
    this.marks = marks;
    this.redraw();
  }

  setAvoid(avoid: readonly Rect[]): void {
    this.avoid = avoid;
    this.look();
  }

  setTool(tool: Tool): void {
    this.tool = tool;
    this.gestures.cancel();
    this.gestures.showCursor();
  }

  private setStill(still: boolean): void {
    this.still = still;
    this.camera.still = still;
  }

  private readonly readTheme = (): void => {
    this.colors = readColors();
    this.font = `600 13.5px ${getComputedStyle(this.host).fontFamily}`;
    this.setPalette(this.palette);
    if (this.cards) this.pictures.forget(); // cards have the colors of the theme
  };

  // --- Moving ----------------------------------------------------------------------------------

  fit(): void {
    this.camera.fit();
    this.look();
  }

  /** Flies to points, or to a box in parts of the whole width and height. */
  flyTo(target: readonly number[] | Bits | Box): void {
    if (!("x0" in target)) {
      const points = target instanceof Uint8Array ? listBits(target) : target;
      const places = this.placesNow();
      const at = (n: number) => places?.get(n) ?? this.finder.at(n);
      if (points.length) this.camera.flyToBox(around(points, { at }));
    } else {
      const corners = [
        this.onMap({ x: target.x0, y: target.y0 }),
        this.onMap({ x: target.x1, y: target.y1 }),
      ];
      this.camera.flyToBox(around([0, 1], { at: (i) => corners[i]! }));
    }
    this.redraw();
  }

  /** Where the pictures are that are there now. */
  private placesNow(): ReadonlyMap<number, Point> | undefined {
    return this.showing?.placesAt(this.camera.view.scale, this.camera.inSight());
  }

  zoom(by: number): void {
    this.camera.zoom(by);
    this.redraw();
  }

  /** Moves with the keys, in steps of a tenth of the window. */
  step(dx: number, dy: number): void {
    this.byKeys = true;
    this.pointer = null;
    const step = Math.min(this.size.width, this.size.height) / 8;
    this.camera.nudge(-dx * step, -dy * step);
    this.redraw();
  }

  private setByKeys(byKeys: boolean): void {
    this.byKeys = byKeys;
    this.redraw();
  }

  /** Moves a mark into sight when it is outside. */
  reveal(mark: MapMark): void {
    const at = this.onMap(mark);
    const { x0, y0, x1, y1 } = this.camera.inSight(true);
    if (at[0] > x0 && at[0] < x1 && at[1] > y0 && at[1] < y1) return;
    const [from, to] = [this.camera.toScreen(at), this.camera.middle];
    this.camera.nudge(to[0] - from[0], to[1] - from[1]);
    this.redraw();
  }

  // --- The pointer -----------------------------------------------------------------------------

  hover(at: Point | null): void {
    this.pointer = at;
    if (at) this.byKeys = false;
    if (at || this.hovered !== null) this.redraw();
  }

  pick(at: Point, touch: boolean): boolean {
    this.byKeys = false;
    const n = this.find(at, touch);
    this.events.onPick(n);
    return n !== null;
  }

  /** What Enter does: picks what is in the middle, or takes all that is in sight as the outline. */
  enter(how: How): void {
    if (this.tool === "move") {
      const n = this.nearMiddle();
      if (n !== null) this.events.onPick(n);
      return;
    }
    const { x0, y0, x1, y1 } = this.camera.inSight(true);
    this.outline = [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ];
    this.drawn(how);
  }

  drawn(how: How): void {
    const { outline } = this;
    if (!outline) return;
    this.outline = null;
    this.fading = { outline, from: performance.now() };
    const elsewhere = [...this.pictures.onMap].flatMap(([n, { now, going }]) =>
      going ? [] : [[n, now.place] as [number, Point]],
    );
    this.events.onDraw(this.finder.inOutline(outline, elsewhere), how);
    this.redraw();
  }

  /** Forgets the outline somebody is drawing. */
  cancel(): void {
    this.gestures.cancel();
  }

  private find(at: Point, touch: boolean): number | null {
    const picture = this.pictures.at(at, this.toScreen);
    if (picture !== null) return picture;
    return this.nearest(at, touch ? 24 : Math.max(9, this.renderer.dot / 2 + 4));
  }

  private nearMiddle(): number | null {
    const { middle } = this.camera;
    let found = this.nearest(middle, Math.min(this.size.width, this.size.height) / 4);
    const away = (at: Point) => Math.hypot(at[0] - middle[0], at[1] - middle[1]);
    let least = found === null ? Infinity : away(this.toScreen(this.finder.at(found)));
    for (const [n, { place, going }] of this.pictures.onMap) {
      const far = away(this.toScreen(place));
      if (!going && far < least) [found, least] = [n, far];
    }
    return found;
  }

  /** The dot closest to a place of the window. */
  private nearest(at: Point, reach: number): number | null {
    const { camera, pictures } = this;
    const isPicture = (n: number) => pictures.onMap.has(n);
    return this.finder.nearest(camera.toMap(at), reach / camera.view.scale, isPicture);
  }

  private readonly toScreen = (place: Point): Point => this.camera.toScreen(place);

  private spotOf(n: number): Spot {
    const picture = this.pictures.onMap.get(n);
    const [x, y] = this.toScreen(picture?.now.place ?? this.finder.at(n));
    const reach = picture ? this.pictures.sizeOf(n, 1).width / 2 : this.renderer.dot / 2;
    return { x, y, reach };
  }

  // --- A frame ---------------------------------------------------------------------------------

  readonly redraw = (): void => {
    if (!this.frame) this.frame = requestAnimationFrame(this.draw);
  };

  private readonly measure = (): void => {
    const { clientWidth: width, clientHeight: height } = this.host;
    if (!width || !height) return;
    const wasPortrait = this.points !== this.given;
    this.size = { width, height };
    if (this.isPortrait !== wasPortrait) this.layOut(true);
    else this.gather();
    // Resizing a canvas empties it, so waiting for the next frame would flicker.
    cancelAnimationFrame(this.frame);
    this.draw(performance.now());
  };

  private readonly draw = (now: number): void => {
    this.frame = 0;
    if (!this.size.width) return;
    const { camera } = this;
    // Without a graphics card a frame can take a second. After a pause it is a usual one.
    const passed = this.last ? Math.max(0, now - this.last) : 16;
    camera.step(now);
    if (camera.view !== this.seen) {
      this.seen = camera.view;
      this.movedAt = now;
      this.resting = false;
    }
    if (this.blendFrom !== null) {
      // The page may still be busy with the change, and the way begins where people see it.
      this.blendFrom = Math.min(this.blendFrom, now);
      this.share = Math.min(1, Math.max(0, now - this.blendFrom) / BLEND);
      if (this.share === 1) {
        this.blendFrom = null;
        this.crosses = false;
      }
    }
    const moving = now - this.movedAt < REST || this.crosses;
    const ratio = window.devicePixelRatio || 1;
    const calm = this.showing && this.showing === this.all ? 1 : 0;
    const share = this.still ? 1 : 1 - Math.exp(-passed / 150);
    this.renderer.calm += (calm - this.renderer.calm) * share;
    const calming = Math.abs(calm - this.renderer.calm) > 0.01;
    this.renderer.draw(camera.view, this.size, ratio, moving, this.share);
    const busy = this.drawOver(now, passed, moving, ratio);
    this.tellHover(moving);
    if (!moving && !this.resting) {
      this.resting = true;
    }
    const goesOn = moving || camera.moving || this.blendFrom !== null || calming || busy;
    this.last = goesOn ? now : 0;
    if (goesOn) this.redraw();
  };

  private tellHover(moving: boolean): void {
    let n: number | null = null;
    if (this.pointer && !moving) n = this.find(this.pointer, false);
    else if (this.byKeys && !moving && this.tool === "move") n = this.nearMiddle();
    if (n === this.hovered) return;
    this.hovered = n;
    if (this.tool === "move") this.host.style.cursor = n !== null && this.pointer ? "pointer" : "";
    this.events.onHover(n, n === null ? { x: 0, y: 0, reach: 0 } : this.spotOf(n));
    this.redraw();
  }

  /** Draws what lies on top of the points. Returns whether something in there is still changing. */
  private drawOver(now: number, passed: number, moving: boolean, ratio: number): boolean {
    const { over: ctx, size } = this;
    const { canvas } = ctx;
    const [width, height] = [Math.round(size.width * ratio), Math.round(size.height * ratio)];
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    const marks = this.placeMarks();
    const missing = this.placePictures(now, passed, moving);
    const way = this.crosses ? (n: number) => along(n, this.share) : null;
    const moves = this.pictures.step(passed, this.still, this.hovered, way);
    const names = this.placeNames(marks, moving, passed);
    this.pictures.draw(ctx, this.toScreen, this.colors, false);
    this.drawNames();
    this.pictures.draw(ctx, this.toScreen, this.colors, true);
    this.drawHover();
    return this.drawOutlines(now) || names || missing || moves;
  }

  private placeMarks(): Rect[] {
    const asked = this.marks.map((mark) => ({
      at: this.toScreen(this.onMap(mark)),
      state: mark.state,
    }));
    const chosen = chooseMarks(asked, this.avoid, this.size);
    const at = pushApart(
      chosen.map((i) => asked[i]!.at),
      MARK_ROOM,
    );
    const places = new Map(chosen.map((i, n) => [i, at[n]!]));
    asked.forEach((mark, i) => {
      const button = this.markHost.children[i] as HTMLElement | undefined;
      const [x, y] = places.get(i) ?? mark.at;
      button?.toggleAttribute("data-left-out", !places.has(i));
      if (button) button.style.transform = `translate(${x}px, ${y}px)`;
    });
    return at.map(([x, y]) => ({ x: x - 17, y: y - 17, width: 34, height: 34 }));
  }

  /** Moves the names to where they belong. Returns whether some are still on their way. */
  private placeNames(marks: Rect[], moving: boolean, passed: number): boolean {
    const { over: ctx, size } = this;
    ctx.font = this.font;
    const panels = this.avoid.map((r) => ({
      x: r.x - 6,
      y: r.y - 6,
      width: r.width + 12,
      height: r.height + 12,
    }));
    const wide = ({ text }: MapName) => {
      if (!this.widths.has(text)) this.widths.set(text, ctx.measureText(text).width);
      return this.widths.get(text)!;
    };
    const asked = this.names.map(({ name, side, alpha }) => ({
      text: name.text,
      at: this.toScreen(this.onMap(name)),
      width: wide(name),
      size: name.size,
      side: alpha > 0 ? side : null,
    }));
    const { width, height } = this.pictures.size;
    const pictures = [...this.pictures.onMap.values()].map(({ now }): Rect => {
      const [x, y] = this.toScreen(now.place);
      return { x: x - width / 2, y: y - height / 2, width, height };
    });
    // Cards say it themselves, and better than a name.
    const hasCards = this.cards && this.showing !== null;
    const sides =
      hasCards || (this.crosses && this.share < NAMED)
        ? asked.map(() => null)
        : placeNames(asked, [...panels, ...marks], size, moving, pictures);
    const change = this.still ? 1 : passed / NAME_FADE;
    let busy = false;
    this.names.forEach((now, i) => {
      const side = sides[i]!;
      const { width } = asked[i]!;
      if (side === null) now.alpha = Math.max(0, now.alpha - change);
      else {
        const [x, y] = offsetOf(side, width);
        const [dx, dy] = [x - now.offset[0], y - now.offset[1]];
        // A name that is there slides to another side, and a new one appears where it belongs.
        const share = now.alpha && Math.hypot(dx, dy) > 0.3 ? 1 - Math.exp(-2.5 * change) : 1;
        now.offset = [now.offset[0] + dx * share, now.offset[1] + dy * share];
        now.alpha = Math.min(1, now.alpha + change);
        now.side = side;
        if (share < 1) busy = true;
      }
      if (now.alpha > 0 && now.alpha < 1) busy = true;
    });
    for (const name of this.parting) name.alpha -= change;
    this.parting = this.parting.filter(({ alpha }) => alpha > 0);
    return busy || this.parting.length > 0;
  }

  private drawNames(): void {
    const { over: ctx, colors } = this;
    const { calm } = this.renderer;
    ctx.font = this.font;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.lineWidth = 4;
    ctx.strokeStyle = colors.map;
    ctx.fillStyle = colors.ink;
    for (const { text, at, alpha } of this.parting) {
      const [x, y] = this.toScreen(at);
      ctx.globalAlpha = alpha * 0.85;
      ctx.strokeText(text, x, y);
      ctx.globalAlpha = alpha;
      ctx.fillText(text, x, y + 0.5);
    }
    for (const { name, offset, alpha } of this.names) {
      if (alpha <= 0) continue;
      const at = this.toScreen(this.onMap(name));
      const [x, y] = [at[0] + offset[0], at[1] + offset[1]];
      ctx.globalAlpha = alpha * 0.85;
      ctx.strokeText(name.text, x, y);
      if (calm > 0.01) {
        // Over pictures only a sheet of its own keeps a name readable.
        const half = this.widths.get(name.text)! / 2 + 9;
        ctx.globalAlpha = alpha * calm;
        ctx.fillStyle = colors.sheet;
        ctx.beginPath();
        ctx.roundRect(x - half, y - 11.5, 2 * half, 23, 11.5);
        ctx.fill();
        ctx.fillStyle = colors.ink;
      }
      ctx.globalAlpha = alpha;
      ctx.fillText(name.text, x, y + 0.5);
    }
    ctx.globalAlpha = 1;
  }

  /** Takes over which points are pictures now, and where. Returns whether some have to be loaded. */
  private placePictures(now: number, passed: number, moving: boolean): boolean {
    const { camera, pictures } = this;
    const { scale } = camera.view;
    const sight = camera.inSight();
    const before = this.showing;
    this.showing =
      this.fitting(this.all, sight, moving) ?? this.fitting(this.bright, sight, moving);
    const homeOf = this.finder.at;
    const write = (words: string) =>
      writeCard(
        words,
        cardsIn(this.size).most,
        getComputedStyle(this.host).fontFamily,
        this.colors,
      );
    if (!this.showing) {
      this.pictures.place([], homeOf, write, false);
      this.renderer.setPictured(pictures.instead);
      return false;
    }
    const size = this.showing.sizeAt(scale);
    if (before !== this.showing && pictures.onMap.size)
      this.grown = pictures.size.width / size.width;
    this.grown = this.still ? 1 : 1 + (this.grown - 1) * Math.exp(-passed / 120);
    if (Math.abs(this.grown - 1) < 0.005) this.grown = 1;
    pictures.size = { width: size.width * this.grown, height: size.height * this.grown };

    const { marked, selected, bright } = this.sets;
    const [x, y] = [size.width / scale, size.height / scale];
    const chosen: Placed[] = [];
    for (const [n, place] of this.showing.placesAt(scale, sight)) {
      if (this.crosses && !pictures.onMap.has(n)) continue; // its point is not there yet
      if (place[0] < sight.x0 - x || place[0] > sight.x1 + x) continue;
      if (place[1] < sight.y0 - y || place[1] > sight.y1 + y) continue;
      chosen.push({
        n,
        place,
        marked: marked !== null && has(marked, n),
        selected: selected !== null && has(selected, n),
        faded: bright !== null && !has(bright, n),
        color: this.frames[this.codes[n]!] ?? null,
      });
    }
    const load = now - this.loadedAt > 200;
    if (load) this.loadedAt = now;
    const missing = pictures.place(chosen, homeOf, write, load);
    this.renderer.setPictured(pictures.instead);
    return missing || this.grown !== 1;
  }

  /** The gallery, if as many of it are in sight as can be pictures. */
  private fitting(gallery: Gallery | null, sight: Box, moving: boolean): Gallery | null {
    if (!gallery) return null;
    if (gallery.fits(gallery.count)) return gallery;
    // Counting is quick, and most of the time there are far too many.
    const slack = moving && gallery === this.showing ? SLACK : 1;
    if (gallery === this.all && !gallery.fits(this.finder.countIn(sight) * 0.4)) return null;
    return gallery.fits(gallery.inBox(sight).length * slack) ? gallery : null;
  }

  private drawHover(): void {
    const { over: ctx, hovered, colors, pictures } = this;
    if (hovered === null || pictures.onMap.has(hovered)) return;
    const [x, y] = this.toScreen(this.finder.at(hovered));
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(6, this.renderer.dot / 2 + 3.5), 0, 7);
    ctx.stroke();
  }

  /** Draws the outline under the finger, and lets the last one fade. Returns whether it still does. */
  private drawOutlines(now: number): boolean {
    if (this.outline) this.drawOutline(this.outline, 1, false);
    if (!this.fading) return false;
    const left = this.still ? 0 : 1 - (now - this.fading.from) / OUTLINE_FADE;
    if (left > 0) this.drawOutline(this.fading.outline, Math.min(1, left), true);
    else this.fading = null;
    return this.fading !== null;
  }

  private drawOutline(outline: readonly Point[], alpha: number, closed: boolean): void {
    const { over: ctx, colors } = this;
    const at = outline.map((point) => this.camera.toScreen(point));
    const [first, last] = [at[0]!, at.at(-1)!];
    ctx.beginPath();
    ctx.moveTo(...first);
    // Curves through the middles of the lines, so that a fast finger draws no corners.
    for (let i = 1; i < at.length - 1; i++) {
      const [a, b] = [at[i]!, at[i + 1]!];
      ctx.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    }
    ctx.lineTo(...last);
    ctx.fillStyle = colors.accent;
    ctx.strokeStyle = colors.accent;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.lineWidth = 2.25;
    ctx.globalAlpha = alpha * 0.16;
    ctx.fill();
    ctx.globalAlpha = alpha;
    if (closed) ctx.closePath();
    ctx.stroke();
    if (!closed) {
      ctx.beginPath();
      ctx.moveTo(...last);
      ctx.lineTo(...first);
      ctx.setLineDash([2, 6]);
      ctx.globalAlpha = alpha * 0.7;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
  }
}

/** The same map on its side. */
function turned({ count, places, aspect }: MapPoints): MapPoints {
  const other = new Uint16Array(places.length);
  for (let i = 0; i < places.length; i += 2) {
    other[i] = places[i + 1]!;
    other[i + 1] = places[i]!;
  }
  return { count, places: other, aspect: 1 / aspect };
}
