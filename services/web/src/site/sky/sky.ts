/**
 * The sky in the page: where people look, what is under the pointer, and how every galaxy gets
 * from how it is to how it should be. The camera and the gestures are those of the product's map.
 * Nothing is drawn while nothing changes.
 */
import { type Box, Camera, type Point, type Rect, type Size } from "@/map/camera";
import { Finder } from "@/map/find";
import { Gestures, type GestureTarget } from "@/map/gestures";
import { Drawing } from "./drawing";
import { type Galaxies, getPicture } from "./galaxies";

/** ms: rows are shown, everything goes to its place, and pictures change how they look. */
const ROWS = 500;
const SORTING = 1900;
const CHANGE = 130;
/** Pictures are this many times larger than the way from one to the next. */
const ROOM = 1.28;
/** Up close they grow less than the space between them. */
const GROWTH = 0.82;
const HOVERED = 118;
const NEAR_FROM = 46;
const DIM = 0.3;
/** Pixels of the sky that go on behind the text on a phone, where they fade. */
const UNDER_TEXT = 12;
/** Pixels above the sky on a phone, so that no mark lies on the links there. */
const OVER_SKY = 14;

export interface SkyEvents {
  /** On a phone the text is below the sky: where it begins, in pixels from the top. */
  textBelow(): number | null;
  /** The galaxy under the pointer and where it is in the window, or null. */
  onHover(n: number | null, at: { x: number; y: number; side: number }): void;
  /** Everything is where it belongs. */
  onSorted(): void;
  /** Called with every frame: where a place of the map is in the window, and how close people are. */
  onFrame(placeOf: (x: number, y: number) => Point, zoom: number): void;
}

export class Sky implements GestureTarget {
  readonly tool = "move";
  readonly camera: Camera;
  outline: Point[] | null = null;

  private readonly drawing: Drawing;
  private readonly finder: Finder;
  private readonly stop = new AbortController();
  private readonly sizes: ResizeObserver;
  private readonly still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  private size: Size = { width: 0, height: 0 };
  private avoid: readonly Rect[] = [];
  private members: readonly number[] | null = null;

  /** For each galaxy how pink it is, how much light it has and how large it is: now, and soon. */
  private readonly now: Float32Array<ArrayBuffer>;
  private readonly soon: Float32Array<ArrayBuffer>;
  private frame = 0;
  /** When the last frame was, while something moves. */
  private last = 0;
  private sorting: number | null = null;
  private isSorted = false;
  private pointer: Point | null = null;
  private hovered: number | null = null;
  /** The one that somebody decides about. */
  private looked: number | null = null;
  private asksForNear = false;

  /** @throws When the browser has no WebGL2. */
  constructor(
    private readonly host: HTMLElement,
    canvas: HTMLCanvasElement,
    private readonly galaxies: Galaxies,
    sheet: ImageBitmap,
    private readonly settled: ReadonlySet<number>,
    private readonly events: SkyEvents,
  ) {
    const style = getComputedStyle(host);
    const color = (name: string) => bytesOf(style.getPropertyValue(name)).map((c) => c / 255);
    this.drawing = new Drawing(canvas, galaxies, sheet, color("--canvas"), color("--need"));
    // The more there are, the closer the camera of the map goes.
    this.camera = new Camera(galaxies.aspect, 9000);
    this.camera.still = this.still;
    this.finder = new Finder(galaxies);
    this.now = new Float32Array(3 * galaxies.count);
    for (let n = 0; n < galaxies.count; n++) this.now.set([0, 0, 1], 3 * n);
    this.soon = this.now.slice();
    this.isSorted = this.still;
    this.aim();

    // Scrolling the page is more common here than zooming. Pinching still zooms.
    const on = { signal: this.stop.signal };
    const scrolls = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
    };
    host.parentElement!.addEventListener("wheel", scrolls, { capture: true, passive: true, ...on });
    new Gestures(host, this, this.stop.signal);
    this.sizes = new ResizeObserver(this.measure);
    this.sizes.observe(host);
    this.measure();
    if (this.isSorted) events.onSorted();
  }

  destroy(): void {
    this.stop.abort();
    this.sizes.disconnect();
    cancelAnimationFrame(this.frame);
    this.frame = -1;
    this.drawing.destroy();
  }

  /** Goes close to some galaxies while the others step back, or shows all of them again. */
  show(members: readonly number[] | null, avoid: readonly Rect[]): void {
    this.members = members;
    this.avoid = avoid;
    this.camera.resize(this.size, avoid);
    this.camera.flyToBox(members ? this.around(members) : this.home());
    this.change();
  }

  /** Makes one stand out, the one that somebody decides about. */
  look(n: number | null): void {
    this.looked = n;
    this.change();
  }

  /** Something about the galaxies is different: which are settled, or which are shown. */
  change(): void {
    this.aim();
    this.redraw();
  }

  /** Works out how every galaxy should look. */
  private aim(): void {
    const { galaxies, soon, members } = this;
    const shown = members && new Set(members);
    for (let n = 0; n < galaxies.count; n++) {
      const isPink = this.isSorted && galaxies.isDisputed(n) && !this.settled.has(n);
      const isHovered = n === this.hovered || n === this.looked;
      soon[3 * n] = isPink ? 1 : 0;
      soon[3 * n + 1] = !shown || shown.has(n) || isHovered ? 1 : DIM;
      soon[3 * n + 2] = isHovered ? Math.max(1.3, HOVERED / this.side) : 1;
    }
  }

  // --- Where people look -------------------------------------------------------------------------

  /** Pixels that a picture is wide. */
  private get side(): number {
    const { count, aspect } = this.galaxies;
    const { scale } = this.camera.view;
    const whole = this.homeScale;
    return ROOM * (whole / Math.sqrt(count * aspect)) * (scale / whole) ** GROWTH;
  }

  /** Pixels for the whole width when all of it is shown: enough to fill the window. */
  private get homeScale(): number {
    const { width, height } = this.size;
    const { aspect } = this.galaxies;
    const below = this.events.textBelow();
    if (below !== null) return (below + UNDER_TEXT - OVER_SKY) * aspect;
    return Math.max(width * 1.01, height * 0.99 * aspect);
  }

  /** The part of the map that the camera has to show for that. */
  private home(): Box {
    const { width, height } = this.size;
    const { aspect } = this.galaxies;
    const scale = this.homeScale;
    const margin = 2 * Math.max(28, Math.min(54, width * 0.045));
    const below = this.events.textBelow();
    const x = below === null ? 0.5 : 0.62;
    const y = below === null ? 0.5 / aspect : (height / 2 - OVER_SKY) / scale;
    const [w, h] = [(width - margin) / scale / 2, (height - margin) / scale / 2];
    return { x0: x - w, x1: x + w, y0: y - h, y1: y + h };
  }

  private around(members: readonly number[]): Box {
    const at = members.map((n) => this.finder.at(n));
    const [xs, ys] = [at.map(([x]) => x), at.map(([, y]) => y)];
    return {
      x0: Math.min(...xs),
      x1: Math.max(...xs),
      y0: Math.min(...ys),
      y1: Math.max(...ys),
    };
  }

  private readonly measure = (): void => {
    const { clientWidth: width, clientHeight: height } = this.host;
    if (!width || !height) return;
    this.size = { width, height };
    this.camera.resize(this.size, this.avoid);
    if (!this.members) {
      this.camera.still = true;
      this.camera.flyToBox(this.home());
      this.camera.still = this.still;
    }
    cancelAnimationFrame(this.frame);
    this.draw(performance.now());
  };

  // --- What the gestures call --------------------------------------------------------------------

  readonly redraw = (): void => {
    if (!this.frame) this.frame = requestAnimationFrame(this.draw);
  };

  hover(at: Point | null): void {
    this.pointer = at;
    this.redraw();
  }

  pick(at: Point): boolean {
    this.pointer = at;
    this.redraw();
    return this.find(at) !== null;
  }

  drawn(): void {}

  private find(at: Point): number | null {
    const radius = Math.max(this.side * 0.6, 14) / this.camera.view.scale;
    return this.finder.nearest(this.camera.toMap(at), radius);
  }

  // --- A frame -----------------------------------------------------------------------------------

  private readonly draw = (time: number): void => {
    this.frame = 0;
    // Without a graphics card a frame can take a second. After a pause it is a usual one.
    const passed = this.last ? Math.max(0, time - this.last) : 16;
    const isMoving = this.camera.step(time);
    // The one that stands out has the same size from close and from far.
    if (isMoving && (this.looked ?? this.hovered) !== null) this.aim();

    let blend = 1;
    if (!this.isSorted) {
      this.sorting ??= time;
      blend = Math.min(1, Math.max(0, time - this.sorting - ROWS) / SORTING);
      if (blend === 1) {
        this.isSorted = true;
        this.aim();
        this.events.onSorted();
      }
    }

    const found = this.isSorted && this.pointer && !isMoving ? this.find(this.pointer) : null;
    if (found !== this.hovered) {
      this.hovered = found;
      this.aim();
      const [x, y] = found === null ? [0, 0] : this.camera.toScreen(this.finder.at(found));
      this.events.onHover(found, { x, y, side: Math.max(HOVERED, this.side * 1.3) });
    }

    const { side } = this;
    const near = this.drawing.hasNear && side > NEAR_FROM ? 1 : 0;
    const share = this.still ? 1 : 1 - Math.exp(-passed / CHANGE);
    this.drawing.sharp += (near - this.drawing.sharp) * share;
    if (Math.abs(near - this.drawing.sharp) < 0.01) this.drawing.sharp = near;
    if (side > NEAR_FROM) this.getNear();
    const isChanging = this.step(share) || this.drawing.sharp !== near;

    const ratio = Math.min(2, devicePixelRatio || 1);
    this.drawing.draw(this.camera.view, this.size, ratio, side, blend);
    const { aspect } = this.galaxies;
    const placeOf = (x: number, y: number) => this.camera.toScreen([x, y / aspect]);
    this.events.onFrame(placeOf, this.camera.view.scale / this.homeScale);
    const goesOn = isMoving || isChanging || !this.isSorted;
    this.last = goesOn ? time : 0;
    if (goesOn) this.redraw();
  };

  /** Moves every galaxy a share of the way to how it should look. Returns whether one is on its way. */
  private step(share: number): boolean {
    const { now, soon } = this;
    let isChanging = false;
    for (let i = 0; i < now.length; i++) {
      const away = soon[i]! - now[i]!;
      if (!away) continue;
      if (Math.abs(away) < 0.004) now[i] = soon[i]!;
      else {
        now[i]! += away * share;
        isChanging = true;
      }
    }
    this.drawing.setStates(now);
    return isChanging;
  }

  /** Gets the pictures for up close, once. */
  private getNear(): void {
    if (this.asksForNear) return;
    this.asksForNear = true;
    Promise.all([getPicture("galaxies/near-1.webp"), getPicture("galaxies/near-2.webp")]).then(
      (sheets) => {
        if (this.stop.signal.aborted) return;
        this.drawing.setNear(sheets);
        this.redraw();
      },
      () => {}, // the small ones stay, only less sharp
    );
  }
}

/** Any CSS color as red, green and blue from 0 to 255. */
function bytesOf(color: string): number[] {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  return [...ctx.getImageData(0, 0, 1, 1).data.subarray(0, 3)];
}
