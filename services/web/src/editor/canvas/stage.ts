/**
 * The drawing surface of the image, video and document editors.
 *
 * Three canvases lie on top of each other: the picture, the shapes, and what changes with every
 * move of the pointer. Each is drawn only when something on it changed, at most once per screen
 * refresh. When drawing all shapes takes too long to keep up with panning and zooming, the last
 * drawing is moved along instead, and drawn sharp again once the view stands still.
 *
 * The same place can be shown several times beside each other, as in the scans of one patient. Each
 * pane has a picture of its own. The view and the shapes are the same in all of them, and drawing
 * works in each.
 */
import { drawShapes, type Look, toPicture, toScreen, type View } from "./draw";
import { type Bounds, clamp, type Point, type Shape } from "./geometry";

export interface StageEvent {
  /** Where it happened, in pixels of the picture. */
  readonly point: Point;
  /** The same on screen, from the top left of the stage. */
  readonly screen: Point;
  /** Every position since the last event, for drawing smooth lines. */
  readonly trail: readonly Point[];
  readonly shift: boolean;
  readonly alt: boolean;
  readonly mod: boolean;
  /** The right button of the mouse. */
  readonly right: boolean;
  /** Made with a finger, which covers what it points at. */
  readonly touch: boolean;
}

export interface StageSize {
  readonly width: number;
  readonly height: number;
  /** Pixels of the screen per CSS pixel. */
  readonly ratio: number;
}

/** What decides what the pointer does. Panning and zooming never get here. */
export interface Controls {
  readonly cursor: string;
  /** Dragging moves the picture. */
  readonly panning: boolean;
  /** Whether a finger that moves from here moves the picture, because it can do nothing else. */
  scrollsAt(event: StageEvent): boolean;
  down(event: StageEvent): void;
  move(event: StageEvent, held: boolean): void;
  up(event: StageEvent): void;
  double(event: StageEvent): void;
  /** Whether a right click here opens a menu. */
  hasMenu(point: Point): boolean;
  /** Where a finger is placing something exactly. What it covers is shown above it. */
  readonly aim: Point | null;
  /** The pointer left, or a second finger made it a zoom. */
  leave(): void;
  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void;
  /** What belongs to the pointer, which is in one pane only. */
  paintAtPointer(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void;
}

/** A picture that is one slice of many, with gray values that people make lighter or darker. */
export interface Turning {
  /** Goes on by some slices, which a wheel or a finger does. */
  turn(by: number): void;
  /** How many there are. */
  readonly count: number;
  /** The right button, or two fingers side by side, moved by so many pixels of the screen. */
  shade(dx: number, dy: number): void;
  /** A finger went to the side: to the next picture of the same place, or to the one before. */
  aside?(by: 1 | -1): void;
  /** Moves only the picture under the pointer, when it can lie elsewhere. Says whether it did. */
  slide?(dx: number, dy: number): boolean;
}

/** Draws the picture itself, for pictures made of parts such as the pages of a document. */
export type Painter = (ctx: CanvasRenderingContext2D, view: View, size: StageSize) => void;

type Layer = "picture" | "shapes" | "overlay";
type Layers = Record<Layer, CanvasRenderingContext2D>;
const LAYERS: Layer[] = ["picture", "shapes", "overlay"];
const MARGIN = 28;
const TOUCH_MARGIN = 20; // the browser of a phone goes back when somebody swipes from its edge
const SETTLE = 110; // ms in which a second finger can still come, before the first one draws
const EDGE = 8; // pixels around paper
const STRAY = 6; // pixels after which a finger is drawing for sure
const LOUPE = { radius: 54, above: 92, grows: 2.2 };
const CLOSEST = 80; // screen pixels per pixel of the picture
export const DOT = 12; // screen pixels; nobody can judge what is smaller, or find it by eye
const STILL = 90; // after this many ms without moving, everything is drawn sharp again
const FAST = 7; // shapes that take fewer ms than this are drawn sharp in every frame ...
const LATE = 22; // ... unless frames come further apart than this
const PER_SLICE = 24; // pixels of a trackpad for the next slice
const FAR = 160; // slices at most that a finger goes through from one edge to the other
const APART = 14; // pixels after which two fingers mean one thing for sure
const GAP = 2; // pixels between panes
const ASIDE = 56; // pixels to the side that lead a finger to the next picture
const RENEW = 300; // while moving on and on, drawn sharp again this often

/** Where paper lies: in the middle, or without a gap at its edges where it has no room. */
const laid = (at: number, from: number, to: number, room: number): number =>
  room - (to - from) > 2 * EDGE ? (room - to - from) / 2 : clamp(at, room - EDGE - to, EDGE - from);

export class Stage {
  view: View = { scale: 1, x: 0, y: 0 };
  /** Size of the picture in its own pixels. */
  width = 1;
  height = 1;
  controls: Controls | null = null;
  look: Look = { fill: 0.12, names: false };
  /** Turning the wheel of a mouse moves the view, as in anything that is read, and does not zoom. */
  scrolls = false;
  /** How large the smallest things get when somebody goes to them, in screen pixels per pixel. */
  closest = 12;
  /** How far the view can move, when that is more than the picture: the pages around this one. */
  extent: Bounds | null = null;
  /** What belongs to the whole picture, when that is more than the picture itself. */
  around: (() => Bounds) | null = null;
  /** Set where the picture is a slice of many. Then Ctrl and the wheel zoom. */
  turning: Turning | null = null;
  /** How much higher than wide a pixel is. */
  tall = 1;
  /** Holding space moves the picture. */
  spacePans = true;
  /** The last thing that pointed was a finger. Before that, whether the screen is made for one. */
  touch = window.matchMedia("(pointer: coarse)").matches;
  /** Somebody pointed with something else than before. */
  onTouch: ((touch: boolean) => void) | null = null;
  /** What is shown. */
  source: CanvasImageSource | Painter | null = null;
  /** How long the last full drawing of the shapes took, in ms. */
  cost = 0;
  /** How many panes are in a row, and which one the pointer is in or was in last. */
  columns = 1;
  over = 0;
  /** One of the two is another one. */
  onPanes: (() => void) | null = null;

  private readonly layers: Layers;
  /** The panes after the first one, each with its picture. */
  private more: { box: HTMLElement; layers: Layers; paint: Painter }[] = [];
  /** Where the pointer is in its pane. */
  private pointed: Point | null = null;
  private readonly stale: Record<Layer, boolean> = { picture: true, shapes: true, overlay: true };
  private size: StageSize = { width: 0, height: 0, ratio: 1 };
  private shapes: readonly Shape[] = [];
  private frame = 0;
  private movedAt = 0;
  /** The view the shapes were drawn in last, and when. */
  private drawn: View = this.view;
  private drawnAt = 0;
  private frameAt = 0;
  /** How many frames came late since the view started to move. */
  private late = 0;
  /** Nobody moved the view yet, so the whole picture stays in sight when the window changes. */
  fitted = true;
  private space = false;
  private pan: { from: Point; view: View } | null = null;
  private pinch: { apart: number; middle: Point; view: View; is: "zoom" | "shade" | null } | null =
    null;
  /** The right button goes down here, and whether it moved since then. */
  private shading: { at: Point; from: Point; moved: boolean } | null = null;
  /** Where a finger goes through the slices from, and what is left over from the last ones. */
  private leafing: { y: number; left: number } | null = null;
  private aside: Point | null = null;
  private wheeled = 0;
  private held: number | null = null;
  private readonly fingers = new Map<number, Point>();
  /** The first finger, until it is sure that no second one follows. */
  private waiting: {
    event: StageEvent;
    pointer: number;
    timer: number | undefined;
    scrolls: boolean;
  } | null = null;
  /** How fast the picture follows a finger, in pixels per ms, to go on when it is gone. */
  private speed: Point = [0, 0];
  private movedLast: { at: Point; time: number } | null = null;
  private gliding = 0;
  private readonly listeners = new Set<(view: View) => void>();
  private readonly observer: ResizeObserver;
  private readonly stop = new AbortController();

  constructor(readonly host: HTMLElement) {
    this.layers = layersIn(host);
    const on = { signal: this.stop.signal };
    host.style.setProperty("-webkit-touch-callout", "none");
    host.addEventListener("wheel", this.wheel, { passive: false, ...on });
    host.addEventListener("pointerdown", this.down, on);
    host.addEventListener("pointermove", this.move, on);
    host.addEventListener("pointerup", this.up, on);
    host.addEventListener("pointercancel", this.cancel, on);
    host.addEventListener("pointerleave", this.leave, on);
    host.addEventListener("dblclick", (e) => this.controls?.double(this.eventOf(e)), on);
    host.addEventListener("contextmenu", this.menu, on);
    window.addEventListener("keydown", this.key, on);
    window.addEventListener("keyup", this.key, on);
    window.addEventListener("blur", () => this.holdSpace(false), on);
    this.observer = new ResizeObserver(this.measure);
    this.observer.observe(host);
    this.measure();
  }

  destroy(): void {
    this.stop.abort();
    this.forget();
    cancelAnimationFrame(this.gliding);
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.host.replaceChildren();
  }

  // --- What is shown -------------------------------------------------------------------------

  /**
   * Shows a picture, stretched to this size. Coordinates are pixels of this size.
   *
   * @param view Where to show it. Without one, a picture of another size is shown as a whole.
   */
  setPicture(
    source: CanvasImageSource | Painter | null,
    width: number,
    height: number,
    view?: View,
  ): void {
    const other = width !== this.width || height !== this.height;
    this.source = source;
    [this.width, this.height] = [width, height];
    this.redraw("picture");
    if (view) {
      this.cost = 0; // the last drawing is of another picture, so it cannot be moved along
      this.fitted = false;
      this.show(view);
    } else if (other) this.showAll();
  }

  /** Shows the same place in several pictures of one size, in as many rows as make them largest. */
  setPanes([first, ...others]: readonly Painter[]): void {
    this.source = first!;
    const isSame = others.length === this.more.length;
    for (const { box } of this.more.splice(others.length)) box.remove();
    others.forEach((paint, i) => {
      const pane = this.more[i];
      if (pane) {
        pane.paint = paint;
        return;
      }
      const box = document.createElement("div");
      box.style.cssText = "position:absolute;overflow:hidden;pointer-events:none";
      this.host.append(box);
      this.more.push({ box, layers: layersIn(box), paint });
    });
    if (isSame) return this.redraw("picture");
    this.over = Math.min(this.over, others.length);
    this.measure();
  }

  /** The size of a pane in pixels of the screen. */
  get room(): { width: number; height: number } {
    return this.split();
  }

  /** From the corner of the first pane to that of another one. */
  private cornerOf(pane: number): Point {
    const { width, height } = this.size;
    const row = Math.floor(pane / this.columns);
    return [(pane % this.columns) * (width + GAP), row * (height + GAP)];
  }

  private split(): { columns: number; width: number; height: number } {
    const { clientWidth, clientHeight } = this.host;
    const count = this.more.length + 1;
    const all = Array.from({ length: count }, (_, i) => {
      const [columns, rows] = [i + 1, Math.ceil(count / (i + 1))];
      const width = Math.floor((clientWidth - GAP * (columns - 1)) / columns);
      const height = Math.floor((clientHeight - GAP * (rows - 1)) / rows);
      return { columns, width, height };
    });
    const grows = (s: { width: number; height: number }) =>
      Math.min(s.width / this.width, s.height / (this.height * this.tall));
    return all.reduce((best, next) => (grows(next) > grows(best) ? next : best));
  }

  setShapes(shapes: readonly Shape[]): void {
    this.shapes = shapes;
    this.redraw("shapes", "overlay");
  }

  /** Shapes step back behind what is selected, which is drawn on top of them. */
  setDim(dim: boolean): void {
    for (const { shapes } of [this.layers, ...this.more.map((pane) => pane.layers)])
      shapes.canvas.style.opacity = dim ? "0.3" : "";
  }

  setLook(look: Look): void {
    this.look = look;
    this.redraw("shapes", "overlay");
  }

  /** A CSS filter for the picture, such as "brightness(1.4)". */
  setFilter(filter: string): void {
    this.layers.picture.canvas.style.filter = filter;
  }

  redraw(...layers: Layer[]): void {
    for (const layer of layers) this.stale[layer] = true;
    if (!this.frame) this.frame = requestAnimationFrame(this.draw);
  }

  /**
   * Takes over the size that the host has now. The browser tells of a new size only with the next
   * frame, too late for whoever wants to show something in it at once.
   */
  readonly measure = (): void => {
    if (!this.host.clientWidth || !this.host.clientHeight) return;
    const before = this.size;
    const { columns, width, height } = this.split();
    this.size = { width, height, ratio: window.devicePixelRatio || 1 };
    this.columns = columns;
    this.onPanes?.();
    this.more.forEach(({ box }, i) => {
      const [left, top] = this.cornerOf(i + 1);
      Object.assign(box.style, {
        left: `${left}px`,
        top: `${top}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
    });
    for (const layer of LAYERS) {
      for (const layers of [this.layers, ...this.more.map((pane) => pane.layers)]) {
        const { canvas } = layers[layer];
        canvas.width = Math.round(width * this.size.ratio);
        canvas.height = Math.round(height * this.size.ratio);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
      }
      this.stale[layer] = true;
    }
    if (this.fitted || !before.width) this.showAll();
    else {
      const { scale, x, y } = this.view;
      this.show({
        scale,
        x: x + (width - before.width) / 2,
        // What people read on a page stays where it is when something opens or grows below it.
        y: this.scrolls ? y : y + (height - before.height) / 2,
      });
    }
    // Resizing a canvas empties it, so waiting for the next frame would flicker.
    this.draw();
  };

  private readonly draw = (): void => {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (!this.size.width) return;
    if (this.size.ratio !== (window.devicePixelRatio || 1)) return this.measure();
    const now = performance.now();
    if (now - this.movedAt > STILL) this.late = 0;
    else if (now - this.frameAt > LATE && this.drawnAt === this.frameAt) this.late += 1;
    this.frameAt = now;
    const { picture, shapes, overlay } = this.stale;
    if (picture) this.drawPicture();
    if (shapes) this.drawShapes();
    if (overlay) this.controls?.paint(this.clear("overlay"), this.view, this.size);
    for (const { layers, paint } of this.more) {
      if (picture) paint(emptied(layers.picture), this.view, this.size);
      if (shapes) {
        layers.shapes.canvas.style.transform = this.layers.shapes.canvas.style.transform;
        if (this.drawnAt === now) copied(this.layers.shapes, layers.shapes);
      }
      if (overlay) copied(this.layers.overlay, layers.overlay);
    }
    if (overlay) this.drawPointed();
  };

  /** What is under the finger, and where the pointer is in the other panes. */
  private drawPointed(): void {
    const panes = [this.layers, ...this.more.map((pane) => pane.layers)];
    this.controls?.paintAtPointer(panes[this.over]!.overlay, this.view, this.size);
    const aim = this.touch && this.held !== null && this.controls?.aim;
    if (aim) this.drawLoupe(panes[this.over]!, toScreen(this.view, aim));
    if (!this.pointed || this.touch) return;
    const [x, y] = this.pointed;
    for (const { overlay: ctx } of panes) {
      if (ctx === panes[this.over]!.overlay) continue;
      ctx.setTransform(this.size.ratio, 0, 0, this.size.ratio, 0, 0);
      ctx.strokeStyle = "rgb(120 235 245 / 0.9)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        // biome-ignore format: four sides
        ctx.moveTo(x + dx * 5, y + dy * 5);
        ctx.lineTo(x + dx * 16, y + dy * 16);
      }
      ctx.stroke();
    }
  }

  /** What is under the finger, larger and beside it. */
  private drawLoupe(layers: Layers, [x, y]: Point): void {
    const ctx = layers.overlay;
    const { width, ratio } = this.size;
    const { radius, above, grows } = LOUPE;
    // Without room above, it goes to the side.
    const over = y - above - radius >= 4;
    const left = x > above + radius + 4 ? x - above : x + above;
    const cx = over ? clamp(x, radius + 4, width - radius - 4) : left;
    const cy = over ? y - above : Math.max(radius + 4, y);
    const around = () => {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, 7);
    };
    const part = (radius * ratio) / grows; // of the layers, in their own pixels
    ctx.save();
    around();
    ctx.fillStyle = getComputedStyle(this.host).backgroundColor;
    ctx.fill();
    ctx.clip();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (const layer of LAYERS) {
      const { canvas } = layers[layer];
      ctx.filter = canvas.style.filter || "none";
      const from = [x * ratio - part, y * ratio - part, part * 2, part * 2] as const;
      const size = radius * 2 * ratio;
      ctx.drawImage(canvas, ...from, (cx - radius) * ratio, (cy - radius) * ratio, size, size);
    }
    ctx.restore();
    around();
    for (const [color, wide] of [
      ["rgb(0 0 0 / 0.35)", 5],
      ["#fff", 3],
    ] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = wide;
      ctx.stroke();
    }
    const cross = new Path2D();
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      cross.moveTo(cx + dx * 4, cy + dy * 4);
      cross.lineTo(cx + dx * 14, cy + dy * 14);
    }
    ctx.stroke(cross);
    ctx.strokeStyle = "#111";
    ctx.lineWidth = 1;
    ctx.stroke(cross);
  }

  /** What people see of the picture and its labels, without the empty room around it. */
  seen(): Promise<Blob> {
    const { width, height, ratio } = this.size;
    const { scale, x, y } = this.view;
    const [left, top] = [Math.max(0, x), Math.max(0, y)];
    const right = Math.min(width, x + this.width * scale);
    const bottom = Math.min(height, y + this.height * this.tall * scale);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, (right - left) * ratio);
    canvas.height = Math.max(1, (bottom - top) * ratio);
    const ctx = canvas.getContext("2d")!;
    for (const layer of ["picture", "shapes"] as const) {
      ctx.drawImage(this.layers[layer].canvas, -left * ratio, -top * ratio);
    }
    return new Promise((done, fail) =>
      canvas.toBlob((blob) => (blob ? done(blob) : fail(new Error("empty"))), "image/webp", 0.92),
    );
  }

  private clear(layer: Layer): CanvasRenderingContext2D {
    this.stale[layer] = false;
    return emptied(this.layers[layer]);
  }

  private drawPicture(): void {
    const ctx = this.clear("picture");
    if (!this.source) return;
    if (typeof this.source === "function") return this.source(ctx, this.view, this.size);
    const { scale, x, y } = this.view;
    const { ratio } = this.size;
    ctx.setTransform(ratio * scale, 0, 0, ratio * scale * this.tall, ratio * x, ratio * y);
    // Up close, people want to see the pixels.
    ctx.imageSmoothingEnabled = scale * ratio < 4;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(this.source, 0, 0, this.width, this.height);
  }

  private drawShapes(): void {
    const { canvas } = this.layers.shapes;
    const { view, drawn, cost, frameAt: now } = this;
    const heavy = cost > FAST || this.late > 2;
    const moving = view !== drawn && now - this.movedAt < STILL;
    if (heavy && moving && (now - this.drawnAt < RENEW || cost > 40)) {
      const grown = view.scale / drawn.scale;
      const [dx, dy] = [view.x - drawn.x * grown, view.y - drawn.y * grown];
      const near = Math.abs(dx) < this.size.width / 2 && Math.abs(dy) < this.size.height / 2;
      if (near && grown > 0.5 && grown < 2.5) {
        canvas.style.transform = `translate(${dx}px, ${dy}px) scale(${grown})`;
        this.redraw("shapes"); // until the view stands still
        return;
      }
    }
    const start = performance.now();
    const ctx = this.clear("shapes");
    const complete = drawShapes(ctx, this.shapes, view, this.size, this.look);
    canvas.style.transform = "";
    this.drawn = view;
    this.drawnAt = now;
    this.cost = performance.now() - start;
    if (!complete) this.redraw("shapes");
  }

  // --- The view ------------------------------------------------------------------------------

  onView(listener: (view: View) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private show(view: View): void {
    const { width, height } = this.size;
    const { tall } = this;
    const scale = clamp(view.scale, this.farthest, CLOSEST);
    // Some of the picture always stays in sight, so nobody gets lost.
    const { x0, y0, x1, y1 } = this.reach;
    const keep = Math.min(80, (this.width * scale) / 2, (this.height * tall * scale) / 2);
    // Pages under a finger stop at their edges, as in every other thing that scrolls.
    const isPaper = this.touch && this.scrolls;
    const within = (at: number, from: number, to: number, room: number) =>
      isPaper
        ? laid(at, from * scale, to * scale, room)
        : clamp(at, keep - to * scale, room - keep - from * scale);
    this.view = {
      scale,
      x: within(view.x, x0, x1, width),
      y: within(view.y, y0 * tall, y1 * tall, height),
      ...(tall !== 1 && { tall }),
    };
    this.movedAt = performance.now();
    this.host.dataset.view = `${this.view.scale} ${this.view.x} ${this.view.y}`;
    this.redraw("picture", "shapes", "overlay");
    for (const listener of this.listeners) listener(this.view);
  }

  /** All that the view can move over. */
  private get reach(): Bounds {
    return this.extent ?? { x0: 0, y0: 0, x1: this.width, y1: this.height };
  }

  /** Where the view lies sideways when it goes to something: a page keeps to the middle. */
  private sideways(x: number, scale: number): number {
    const { x0, x1 } = this.reach;
    return this.scrolls ? laid(x, x0 * scale, x1 * scale, this.size.width) : x;
  }

  private get farthest(): number {
    return Math.min(1, 60 / Math.max(this.width, this.height));
  }

  moveTo(view: View): void {
    this.fitted = false;
    this.show(view);
  }

  showAll(): void {
    this.fitted = true;
    const { width, height } = this.size;
    const all = this.around?.() ?? { x0: 0, y0: 0, x1: this.width, y1: this.height };
    const margin = this.touch ? TOUCH_MARGIN : MARGIN;
    this.enclose(all, Math.min(margin, width / 10, height / 10), CLOSEST);
  }

  /** Shows a part of the picture as large as is useful. */
  zoomInto(part: Bounds, closest = this.closest): void {
    this.fitted = false;
    this.enclose(part, Math.min(this.size.width, this.size.height) / 5, closest);
  }

  private enclose(b: Bounds, margin: number, closest: number): void {
    const { width, height } = this.size;
    if (!width) return;
    const scale = Math.min(
      (width - 2 * margin) / Math.max(b.x1 - b.x0, 1),
      (height - 2 * margin) / Math.max((b.y1 - b.y0) * this.tall, 1),
      closest,
    );
    this.show({
      scale,
      x: this.sideways(width / 2 - ((b.x0 + b.x1) / 2) * scale, scale),
      y: height / 2 - ((b.y0 + b.y1) / 2) * this.tall * scale,
    });
  }

  /**
   * Shows a thing so large that it can be judged. The view stays where it is when that is so
   * already, because the eye finds its way in a picture that stands still.
   *
   * @param covered How much of the lower edge something else lies on, in pixels of the screen.
   * @param isClose Its edges or its words are what is judged.
   */
  bring(given: Bounds, covered = 0, isClose = false): void {
    const part = this.upright(given);
    const { width } = this.size;
    const height = this.size.height - covered;
    const [w, h] = [Math.max(part.x1 - part.x0, 1), Math.max(part.y1 - part.y0, 1)];
    const { x, y } = this.view;
    let { scale } = this.view;
    const fits = Math.min((width - 2 * MARGIN) / w, (height - 2 * MARGIN) / h);
    const size = Math.max(w, h);
    // Words are read a little larger than printed, and the ones around a number say what it is. A
    // thing in a picture is known by what is around it, and not in pixels that are larger than six.
    const close = this.scrolls ? Math.min(fits, 1.5) : Math.min(fits * 0.7, 6);
    if (size * scale < 90) scale = this.scrolls ? Math.max(scale, close) : Math.min(180 / size, 12);
    if (isClose && scale < close * 0.8) scale = close;
    scale = Math.min(scale, fits);
    const into = (at: number, size: number, room: number) =>
      clamp(at, MARGIN, Math.max(MARGIN, room - MARGIN - size));
    const same = scale === this.view.scale;
    const left = same ? into(part.x0 * scale + x, w * scale, width) : (width - w * scale) / 2;
    const top = same ? into(part.y0 * scale + y, h * scale, height) : (height - h * scale) / 2;
    const next = { scale, x: left - part.x0 * scale, y: top - part.y0 * scale };
    if (same && next.x === x && next.y === y) return;
    if (!same) next.x = this.sideways(next.x, scale);
    this.fitted = false;
    this.show(next);
  }

  /** A part of the picture as if pixels were as high as wide. */
  private upright({ x0, y0, x1, y1 }: Bounds): Bounds {
    return { x0, y0: y0 * this.tall, x1, y1: y1 * this.tall };
  }

  /** Moves the view only as far as needed to see a part of the picture. */
  reveal(given: Bounds): void {
    const part = this.upright(given);
    const { width, height } = this.size;
    const { scale, x, y } = this.view;
    const [w, h] = [(part.x1 - part.x0) * scale, (part.y1 - part.y0) * scale];
    if (w > width || h > height || Math.max(w, h) < DOT) return this.zoomInto(given);
    const into = (at: number, size: number, room: number) =>
      at < MARGIN ? MARGIN - at : at + size > room - MARGIN ? room - MARGIN - at - size : 0;
    const dx = into(part.x0 * scale + x, w, width);
    const dy = into(part.y0 * scale + y, h, height);
    if (!dx && !dy) return;
    this.fitted = false;
    this.show({ scale, x: x + dx, y: y + dy });
  }

  /** Zooms, keeping a point of the screen where it is. Without one, that is the middle. */
  zoom(factor: number, at: Point = [this.size.width / 2, this.size.height / 2]): void {
    this.fitted = false;
    const scale = clamp(this.view.scale * factor, this.farthest, CLOSEST);
    const [px, py] = toPicture(this.view, at);
    this.show({ scale, x: at[0] - px * scale, y: at[1] - py * scale * this.tall });
  }

  /** Shows the picture at this many screen pixels per pixel. */
  zoomTo(scale: number): void {
    this.zoom(scale / this.view.scale);
  }

  private readonly wheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (!event.buttons) this.enter(event);
    const at = this.at(event);
    const { deltaX, deltaY, deltaMode } = event;
    if (event.ctrlKey || event.metaKey) {
      // Pinching on a trackpad arrives as a wheel with Ctrl held.
      return this.zoom(Math.exp(-clamp(deltaY, -40, 40) * 0.012), at);
    }
    const { wheelDeltaY } = event as unknown as { wheelDeltaY?: number };
    const trackpad = deltaMode === 0 && (!wheelDeltaY || wheelDeltaY === -3 * deltaY);
    const line = deltaMode === 1 ? 33 : 1;
    if (this.turning && this.turning.count > 1 && !event.shiftKey) {
      // Each notch of a wheel is a slice.
      this.wheeled = trackpad ? this.wheeled + deltaY / PER_SLICE : Math.sign(deltaY);
      const by = Math.trunc(this.wheeled);
      this.wheeled -= by;
      if (by) this.turning.turn(by);
      return;
    }
    if (trackpad || event.shiftKey || this.scrolls) {
      this.fitted = false;
      const { scale, x, y } = this.view;
      return this.show({ scale, x: x - deltaX * line, y: y - deltaY * line });
    }
    const pixels = deltaY * line;
    this.zoom(Math.exp(-clamp(pixels, -120, 120) * 0.0022), at);
  };

  // --- The pointer ---------------------------------------------------------------------------

  private at(event: MouseEvent): Point {
    const box = this.host.getBoundingClientRect();
    const [left, top] = this.cornerOf(this.over);
    return [event.clientX - box.left - left, event.clientY - box.top - top];
  }

  /** The pane under the pointer is the one that counts, until something is held down there. */
  private enter(event: MouseEvent): void {
    if (!this.more.length) return;
    const box = this.host.getBoundingClientRect();
    const { width, height } = this.size;
    const column = Math.floor((event.clientX - box.left) / (width + GAP));
    const row = Math.floor((event.clientY - box.top) / (height + GAP));
    const over = row * this.columns + Math.min(this.columns - 1, column);
    if (over === this.over || over < 0 || over > this.more.length) return;
    this.over = over;
    this.onPanes?.();
  }

  private eventOf(event: MouseEvent): StageEvent {
    const screen = this.at(event);
    // Browsers have getCoalescedEvents only where a page came over HTTPS or from this computer.
    const between =
      event instanceof PointerEvent && event.type === "pointermove"
        ? (event.getCoalescedEvents?.() ?? []).map((e) => toPicture(this.view, this.at(e)))
        : [];
    const point = toPicture(this.view, screen);
    return {
      point,
      screen,
      trail: between.length ? between : [point],
      shift: event.shiftKey,
      alt: event.altKey,
      mod: event.metaKey || event.ctrlKey,
      right: event.button === 2 || (event.buttons & 2) !== 0,
      touch: event instanceof PointerEvent && event.pointerType === "touch",
    };
  }

  /** Shows the cursor for what a click would do now. */
  refreshCursor(): void {
    const { controls, host } = this;
    host.style.cursor = this.pan
      ? "grabbing"
      : this.space || controls?.panning
        ? "grab"
        : (controls?.cursor ?? "default");
  }

  private readonly down = (event: PointerEvent): void => {
    cancelAnimationFrame(this.gliding);
    if (!this.fingers.size && this.held === null) this.enter(event);
    const at = this.at(event);
    const touch = event.pointerType === "touch";
    if (touch !== this.touch) {
      this.touch = touch;
      this.onTouch?.(touch);
    }
    if (touch) {
      this.fingers.set(event.pointerId, at);
      this.host.setPointerCapture(event.pointerId);
      if (this.fingers.size === 2) {
        // The first finger was the beginning of a zoom, so what it started is forgotten.
        if (!this.forget()) this.controls?.leave();
        this.held = null;
        this.pan = null;
        this.leafing = null;
        this.pinch = { ...this.spread(), view: this.view, is: this.turning ? null : "zoom" };
      }
      if (this.fingers.size > 1) return;
    }
    if (this.held !== null || this.pan) return;
    this.host.setPointerCapture(event.pointerId);
    if (event.button === 2 && this.turning) {
      this.shading = { at, from: at, moved: false };
    } else if (event.button === 1 || this.space || this.controls?.panning) {
      event.preventDefault();
      this.pan = { from: at, view: this.view };
    } else if (touch) {
      const first = this.eventOf(event);
      const scrolls = this.controls?.scrollsAt(first) ?? false;
      const timer = scrolls ? undefined : window.setTimeout(() => this.begin(), SETTLE);
      this.waiting = { event: first, pointer: event.pointerId, timer, scrolls };
    } else {
      this.held = event.pointerId;
      this.controls?.down(this.eventOf(event));
    }
    this.refreshCursor();
  };

  private time(at: Point, time: number): void {
    const last = this.movedLast;
    this.movedLast = { at, time };
    if (!last || time <= last.time) return;
    const now = [0, 1].map((i) => (at[i]! - last.at[i]!) / (time - last.time)) as [number, number];
    const old = time - last.time > 60 ? 0 : 0.6;
    this.speed = [
      this.speed[0] * old + now[0] * (1 - old),
      this.speed[1] * old + now[1] * (1 - old),
    ];
  }

  /** Goes on for a moment, as everything does that is moved with a finger. */
  private glide(until: number): void {
    const last = this.movedLast;
    this.movedLast = null;
    let [vx, vy] = this.speed;
    this.speed = [0, 0];
    if (!last || until - last.time > 60 || Math.hypot(vx, vy) < 0.15) return;
    let before = performance.now();
    const step = (now: number) => {
      const passed = Math.min(40, now - before);
      before = now;
      const { scale, x, y } = this.view;
      this.show({ scale, x: x + vx * passed, y: y + vy * passed });
      const slower = Math.exp(-passed / 325);
      [vx, vy] = [vx * slower, vy * slower];
      this.gliding = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : 0;
    };
    this.gliding = requestAnimationFrame(step);
  }

  /** No second finger came, so the first one draws or selects. */
  private begin(): void {
    const { waiting } = this;
    if (!waiting) return;
    this.forget();
    this.held = waiting.pointer;
    this.controls?.down(waiting.event);
    this.redraw("overlay");
  }

  /** Returns whether a finger was waiting. */
  private forget(): boolean {
    const { waiting } = this;
    clearTimeout(waiting?.timer);
    this.waiting = null;
    return waiting !== null;
  }

  private readonly move = (event: PointerEvent): void => {
    if (!event.buttons && !this.fingers.size) this.enter(event);
    this.pointed = this.at(event);
    if (this.fingers.has(event.pointerId)) this.fingers.set(event.pointerId, this.at(event));
    if (this.waiting?.pointer === event.pointerId) {
      const [[x, y], [fromX, fromY]] = [this.at(event), this.waiting.event.screen];
      if (Math.hypot(x - fromX, y - fromY) < STRAY) return;
      if (this.waiting.scrolls) {
        this.forget();
        if (this.turning?.aside && Math.abs(x - fromX) > Math.abs(y - fromY)) this.aside = [x, y];
        else if (this.turning && this.turning.count > 1) this.leafing = { y, left: 0 };
        else this.pan = { from: [x, y], view: this.view };
      } else this.begin();
    }
    if (this.shading) this.shade(this.shading, this.at(event));
    else if (this.leafing) this.leaf(this.leafing, this.at(event)[1]);
    else if (this.pinch) {
      if (this.fingers.size < 2) return;
      const { apart, middle } = this.spread();
      const { view } = this.pinch;
      if (!this.pinch.is) {
        const [dx, dy] = [middle[0] - this.pinch.middle[0], middle[1] - this.pinch.middle[1]];
        if (Math.abs(apart - this.pinch.apart) > APART) this.pinch.is = "zoom";
        else if (Math.hypot(dx, dy) > APART) this.pinch.is = "shade";
        else return;
      }
      if (this.pinch.is === "shade") {
        const { middle: from } = this.pinch;
        this.pinch.middle = middle;
        return this.turning!.shade((middle[0] - from[0]) * 2, (middle[1] - from[1]) * 2);
      }
      const scale = clamp((view.scale * apart) / this.pinch.apart, this.farthest, CLOSEST);
      const [px, py] = toPicture(view, this.pinch.middle);
      this.fitted = false;
      this.show({ scale, x: middle[0] - px * scale, y: middle[1] - py * scale * this.tall });
    } else if (this.pan) {
      const [x, y] = this.at(event);
      const { from, view } = this.pan;
      if (this.turning?.slide?.(x - from[0], y - from[1])) {
        this.pan = { from: [x, y], view };
        return;
      }
      this.fitted = false;
      this.show({ scale: view.scale, x: view.x + x - from[0], y: view.y + y - from[1] });
      if (event.pointerType === "touch") this.time([x, y], event.timeStamp);
    } else if (this.held === null ? !this.fingers.size : this.held === event.pointerId) {
      this.controls?.move(this.eventOf(event), this.held !== null);
      this.refreshCursor();
    }
  };

  /** A drag with the right button. A click with it still opens the menu, once it goes up. */
  private shade(shading: { at: Point; from: Point; moved: boolean }, [x, y]: Point): void {
    const [dx, dy] = [x - shading.at[0], y - shading.at[1]];
    shading.moved ||= Math.hypot(x - shading.from[0], y - shading.from[1]) > 3;
    if (!shading.moved) return;
    shading.at = [x, y];
    this.turning?.shade(dx, dy);
  }

  /** From the top of the picture to its end, a finger goes through all slices, or through many. */
  private leaf(leafing: { y: number; left: number }, y: number): void {
    const { count, turn } = this.turning!;
    const share = (y - leafing.y) / this.size.height;
    leafing.y = y;
    leafing.left += share * Math.min(FAR, Math.max(count, 24)) * 1.2;
    const by = Math.trunc(leafing.left);
    leafing.left -= by;
    if (by) turn.call(this.turning, by);
  }

  private readonly up = (event: PointerEvent): void => {
    this.lift(event);
    this.leafing = null;
    const { shading, aside } = this;
    this.aside = null;
    if (aside) {
      const gone = this.at(event)[0] - aside[0];
      if (Math.abs(gone) > ASIDE - STRAY) this.turning?.aside?.(gone < 0 ? 1 : -1);
    }
    this.shading = null;
    if (shading && !shading.moved) {
      const at = this.eventOf(event);
      this.controls?.down({ ...at, right: true });
      this.controls?.up({ ...at, right: true });
      const { clientX, clientY } = event;
      const asks = { bubbles: true, cancelable: true, button: 2, clientX, clientY };
      this.host.dispatchEvent(new MouseEvent("contextmenu", asks));
    }
    if (this.waiting?.pointer === event.pointerId) this.begin(); // a tap
    if (this.pan) {
      this.pan = null;
      if (event.pointerType === "touch") this.glide(event.timeStamp);
    } else if (this.held === event.pointerId) {
      this.held = null;
      this.controls?.up(this.eventOf(event));
    }
    this.refreshCursor();
  };

  private readonly cancel = (event: PointerEvent): void => {
    this.lift(event);
    this.forget();
    this.pan = null;
    this.held = null;
    this.shading = null;
    this.leafing = null;
    this.aside = null;
    this.controls?.leave();
  };

  private readonly menu = (event: MouseEvent): void => {
    // It would open while the button is still down. Going up asks again, see above.
    if (this.turning && event.isTrusted && !event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this.touch || !this.controls?.hasMenu(this.eventOf(event).point)) event.preventDefault();
  };

  private readonly leave = (): void => {
    this.pointed = null;
    if (this.held === null && !this.pan && !this.waiting && !this.shading) this.controls?.leave();
  };

  private lift(event: PointerEvent): void {
    this.fingers.delete(event.pointerId);
    // Fingers rarely leave together. The one that stays does nothing more.
    if (!this.fingers.size) this.pinch = null;
  }

  private spread(): { apart: number; middle: Point } {
    const [a, b] = [...this.fingers.values()] as [Point, Point];
    return {
      apart: Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1])),
      middle: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    };
  }

  /** Holding space moves the picture, whatever the tool. */
  private readonly key = (event: KeyboardEvent): void => {
    if (event.code === "Space") {
      if (!this.spacePans) return;
      // Wherever the key goes up, it is not held any more.
      if (event.type === "keyup") return this.holdSpace(false);
      const target = event.target as Element | null;
      // Somebody types, or presses a button they reached with the keyboard.
      const words = "input, textarea, select, [contenteditable], :focus-visible";
      if (target !== this.host && target?.matches?.(words)) return;
      event.preventDefault();
      this.holdSpace(true);
    } else if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) {
      this.refreshCursor();
    }
  };

  private holdSpace(on: boolean): void {
    if (this.space === on) return;
    this.space = on;
    this.refreshCursor();
    this.redraw("overlay");
  }
}

/** The canvases of a pane, on top of each other. */
function layersIn(box: HTMLElement): Layers {
  const make = () => {
    const canvas = document.createElement("canvas");
    canvas.ariaHidden = "true";
    canvas.style.cssText =
      "position:absolute;left:0;top:0;pointer-events:none;transform-origin:0 0";
    box.append(canvas);
    return canvas.getContext("2d", { desynchronized: false })!;
  };
  return { picture: make(), shapes: make(), overlay: make() };
}

function emptied(ctx: CanvasRenderingContext2D): CanvasRenderingContext2D {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  return ctx;
}

const copied = (from: CanvasRenderingContext2D, to: CanvasRenderingContext2D): void =>
  emptied(to).drawImage(from.canvas, 0, 0);
