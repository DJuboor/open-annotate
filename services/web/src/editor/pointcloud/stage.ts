/**
 * Draws the scan in its four views: when, from where, and how much of it. When nothing changes,
 * nothing is drawn.
 */
import type { Cloud } from "./cloud";
import { add, type Box, turned, type Vec } from "./cuboid";
import {
  Eye,
  type Lens,
  type Look,
  type Pane,
  type Rect,
  SIDE_NAMES,
  type Side,
  sideLens,
} from "./eye";
import { type PointLook, PointScene } from "./scene";

/** What the stage asks about while it draws. */
interface Shown {
  readonly points: PointLook;
  /** The box in the side views. */
  readonly current: { readonly id: string; readonly box: Box } | null;
  /** The side views stand still around this box while it is being changed. */
  readonly frozen: Box | null;
  readonly sensor: Vec | null;
  /** Draws what lies on top of the points. */
  paint(ctx: CanvasRenderingContext2D): void;
  /** The browser took the graphics card away, or gave it back. */
  lose(lost: boolean): void;
}

const LATE = 30; // ms between frames; slower than this, fewer points are drawn while moving
const STILL = 160;
const FLIGHT = 220;

export class Stage {
  readonly eye = new Eye();
  readonly scene: PointScene;
  main!: Lens;
  sides: Partial<Record<Side, Lens>> = {};
  size = { width: 0, height: 0, ratio: 1 };

  private readonly overlay: CanvasRenderingContext2D;
  private readonly observer = new ResizeObserver(() => this.measure());
  private readonly canvases: HTMLCanvasElement[];
  private lost = false;
  private rects!: Record<Pane, Rect>;
  private readonly spans: Record<Side, number> = { top: 0, side: 0, front: 0 };
  private spanOf: string | null = null;
  private frame = 0;
  /** The points have to be drawn again, and not only what lies on top. */
  private stale = true;
  private frameAt = 0;
  private movedAt = -1e9;
  private moving = false;
  /** Grows with every frame that comes late while the view moves. */
  private late = 0;
  private flight: { from: Look; to: Look; at: number } | null = null;

  /** @param host Holds one element for every view, marked with data-pane. */
  constructor(
    private readonly host: HTMLElement,
    private cloud: Cloud,
    private readonly level: number,
    private readonly shown: Shown,
  ) {
    const [picture, drawing] = [0, 1].map(() => {
      const canvas = document.createElement("canvas");
      canvas.ariaHidden = "true";
      canvas.style.cssText =
        "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none";
      return canvas;
    }) as [HTMLCanvasElement, HTMLCanvasElement];
    this.canvases = [picture, drawing];
    host.prepend(picture, drawing);
    this.overlay = drawing.getContext("2d")!;
    this.scene = new PointScene(picture);
    this.scene.setCloud(cloud);
    picture.addEventListener("webglcontextlost", () => this.lose(true));
    picture.addEventListener("webglcontextrestored", () => this.lose(false));
    this.eye.look = this.wholeScene();
  }

  /**
   * Shows another scan.
   *
   * @param by How far to move the view along with it.
   */
  setCloud(cloud: Cloud, by: Vec): void {
    this.cloud = cloud;
    this.scene.setCloud(cloud);
    const move = (look: Look): Look => ({ ...look, target: add(look.target, by) });
    this.eye.look = move(this.eye.look);
    if (this.flight) {
      const { from, to, at } = this.flight;
      this.flight = { from: move(from), to: move(to), at };
    }
    this.redraw();
  }

  private lose(lost: boolean): void {
    this.lost = lost;
    this.shown.lose(lost);
    if (lost) return;
    this.scene.prepare();
    this.redraw();
  }

  start(): void {
    this.measure();
    this.observer.observe(this.host);
  }

  destroy(): void {
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.frame = -1;
    this.scene.destroy();
    for (const canvas of this.canvases) canvas.remove();
  }

  // --- The view ------------------------------------------------------------------------------

  /** Around the sensor when there is one, or else everything. */
  private wholeScene(): Look {
    const { min, max } = this.cloud;
    const wide = Math.hypot(max[0] - min[0], max[1] - min[1]);
    const { sensor } = this.shown;
    const middle = sensor ?? [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, 0];
    return {
      target: [middle[0], middle[1], this.level],
      distance: Math.max(4, sensor ? Math.min(45, wide * 0.8) : wide * 0.8),
      around: 0,
      down: 38,
    };
  }

  showAll(): void {
    this.fly(this.wholeScene());
  }

  /** Moves the camera so that people see where it goes. */
  fly(to: Look): void {
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (still) this.eye.look = to;
    else this.flight = { from: this.eye.look, to, at: performance.now() };
    this.moved();
  }

  zoom(by: number): void {
    this.eye.zoom(by, this.eye.look.target);
    this.moved();
  }

  /** The view moved because somebody moved it. */
  moved(): void {
    this.movedAt = performance.now();
    this.redraw();
  }

  zoomSide(side: Side, by: number): void {
    this.spans[side] = Math.min(60, Math.max(0.3, this.spans[side] * by));
    this.redraw();
  }

  paneOf(name: Pane): Rect {
    return this.rects[name];
  }

  paneAt(x: number, y: number): Pane | null {
    // The others lie on top of the large one.
    for (const name of ["camera", ...SIDE_NAMES, "main"] as const) {
      const r = this.rects[name];
      if (!r) continue;
      if (x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height) return name;
    }
    return null;
  }

  // --- Drawing -------------------------------------------------------------------------------

  redraw(what: "all" | "overlay" = "all"): void {
    if (what === "all") this.stale = true;
    if (!this.frame) this.frame = requestAnimationFrame(this.draw);
  }

  /** Other views are shown, or in another place. A hidden one has no width. */
  arrange(): void {
    this.place();
    this.redraw();
  }

  private place(): void {
    const origin = this.host.getBoundingClientRect();
    this.rects = Object.fromEntries(
      Array.from(this.host.querySelectorAll<HTMLElement>("[data-pane]"), (pane) => {
        const r = pane.getBoundingClientRect();
        const rect = { x: r.x - origin.x, y: r.y - origin.y, width: r.width, height: r.height };
        return [pane.dataset.pane, rect];
      }),
    ) as Record<Pane, Rect>;
  }

  private readonly measure = (): void => {
    const { clientWidth: width, clientHeight: height } = this.host;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    this.size = { width, height, ratio };
    this.place();
    this.overlay.canvas.width = Math.round(width * ratio);
    this.overlay.canvas.height = Math.round(height * ratio);
    this.scene.resize(width, height);
    this.stale = true;
    // Resizing a canvas empties it, so waiting for the next frame would flicker.
    this.draw();
  };

  private readonly draw = (): void => {
    if (this.frame < 0 || !this.size.width) return;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.size.ratio !== (window.devicePixelRatio || 1)) return this.measure();
    const now = performance.now();
    this.advance(now);
    const moving = this.movedAt > this.frameAt || now - this.movedAt < STILL;
    const waited = now - this.frameAt;
    // The pause before somebody starts to move says nothing about the graphics card.
    if (!moving || !this.moving) this.late = 0;
    else if (waited > LATE) this.late = Math.min(this.late + waited / LATE, 9);
    else this.late = Math.max(this.late - 0.3, 0);
    [this.frameAt, this.moving] = [now, moving];
    if (this.rects.main.width || !this.main) this.main = this.eye.lens(this.rects.main);
    this.aimSides();
    if (this.stale && !this.lost) this.drawScene(moving && this.late > 3);
    const { overlay: ctx, size } = this;
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    this.shown.paint(ctx);
  };

  private advance(now: number): void {
    if (!this.flight) return;
    const { from, to, at } = this.flight;
    const t = Math.min(1, (now - at) / FLIGHT);
    const share = 1 - (1 - t) ** 3;
    const mix = (a: number, b: number) => a + (b - a) * share;
    this.eye.look = {
      target: from.target.map((v, i) => mix(v, to.target[i]!)) as unknown as Vec,
      distance: from.distance * (to.distance / from.distance) ** share,
      around: from.around + turned(to.around - from.around) * share,
      down: mix(from.down, to.down),
    };
    if (t < 1) this.moved();
    else this.flight = null;
  }

  /** Lets go of a flight, because somebody took the camera. */
  land(): void {
    this.flight = null;
  }

  private aimSides(): void {
    const { current, frozen } = this.shown;
    this.sides = {};
    if (!current) return;
    const box = frozen ?? current.box;
    const [l, w, h] = box.size;
    for (const name of SIDE_NAMES) {
      const rect = this.rects[name];
      if (!rect.width) continue;
      const [wide, tall] = { top: [w, l], side: [l, h], front: [w, h] }[name] as [number, number];
      const fits = Math.max(tall, (wide * rect.height) / rect.width);
      // Another box starts at a fitting size. After that the size only changes when it has to.
      const share = fits / this.spans[name];
      if (this.spanOf !== current.id || share > 0.92 || share < 0.12)
        this.spans[name] = Math.max(fits / 0.62, 0.6);
      this.sides[name] = sideLens(name, box, this.spans[name], rect);
    }
    this.spanOf = current.id;
  }

  private drawScene(few: boolean): void {
    const { scene, cloud, size, sides } = this;
    scene.setLook(this.shown.points);
    const box = this.shown.current?.box ?? null;
    const reach = box
      ? Math.max(...SIDE_NAMES.map((n) => this.spans[n] * 1.2), Math.hypot(...box.size))
      : 0;
    scene.setBox(cloud, box, reach);
    if (this.rects.main.width) scene.drawMain(this.main, size.height, cloud, few);
    else scene.clear(size.width, size.height);
    for (const name of SIDE_NAMES) {
      const lens = sides[name];
      if (!lens || !box) continue;
      // Half a meter beyond the box is enough to see what a side ends at.
      const deep = { top: 2, side: 1, front: 0 }[name];
      const around = [1e3, 1e3, 1e3];
      around[deep] = 1 + 1 / box.size[deep]!;
      scene.drawSide(lens, size.height, around as [number, number, number]);
    }
    // What was left out while moving is drawn as soon as the view stands still.
    this.stale = few;
    if (few) this.settle();
  }

  private settling: ReturnType<typeof setTimeout> | undefined;
  private settle(): void {
    clearTimeout(this.settling);
    this.settling = setTimeout(() => this.redraw(), STILL + 20);
  }
}
