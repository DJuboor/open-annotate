/**
 * Polygons and lines: click point after point, or keep the button down and draw freely. With
 * Alt, a new ring goes into the selected polygon: a hole when it lies inside, or else another
 * part of the same thing. For classes that only allow masks, the outline is filled.
 */
import type { Payloads } from "../../types";
import type { Board, Buttons, Tool } from "../board";
import { cutOut, type Form, join, toMask } from "../convert";
import { contains, drawHandle, drawName, INK, toPicture, toScreen, type View } from "../draw";
import { areaOfRing, around, type Point, simplify } from "../geometry";
import { Bitmap } from "../mask";
import type { StageEvent, StageSize } from "../stage";

const CLOSE = 9;
const RESTS = 250; // ms after which a finger places a point, and does not draw freely

export class OutlineTool implements Tool {
  readonly makes;
  readonly cursor = "crosshair";
  private points: Point[] = [];
  /** How many points there were before drawing freely. */
  private free: number | null = null;
  private pressed: StageEvent | null = null;
  private pressedAt = 0;
  /** How many points there were before the button went down. */
  private before = 0;
  /** A finger that rested first moves the point under the loupe. */
  private placing = false;
  /** The polygon that gets the new ring. */
  private into: string | null = null;

  constructor(
    private readonly board: Board,
    private readonly kind: "polygon" | "polyline",
  ) {
    this.makes = kind === "polygon" ? (["polygon", "mask"] as const) : (["polyline"] as const);
  }

  get busy(): boolean {
    return this.points.length > 0;
  }

  get hint(): string {
    if (this.board.state.touch) {
      if (this.board.state.alt) return "Draw around the part or the hole";
      if (!this.busy) return "Tap points, or draw around it";
      if (this.points.length < this.least) return "Tap the next point";
      return this.kind === "polygon" ? "Tap the first point to close" : "Tap the next point";
    }
    if (!this.busy)
      return this.kind === "polygon"
        ? "Click points or draw freely. Hold Alt to add a hole or a part to the selected label"
        : this.board.options.straight
          ? "Pull from one end to the other, or click points"
          : "Click points or draw freely";
    if (this.points.length < this.least) return "Click the next point";
    return this.kind === "polygon"
      ? "Click the first point or press Enter to close. Backspace removes a point"
      : "Double-click or press Enter to finish. Backspace removes a point";
  }

  get buttons(): Buttons {
    if (this.busy) return this.points.length < this.least ? {} : { finish: "Done" };
    const [chosen] = this.board.selected;
    const fits = chosen?.kind === "polygon" || chosen?.kind === "mask";
    return this.kind === "polygon" && fits ? { alt: "Add a part or a hole" } : {};
  }

  get aim(): Point | null {
    return (this.pressed && this.points.at(-1)) ?? null;
  }

  /** Pulled from one end of something to the other, to measure it. */
  private get isStraight(): boolean {
    return this.kind === "polyline" && !!this.board.options.straight;
  }

  private get least(): number {
    return this.kind === "polygon" ? 3 : 2;
  }

  private place(event: StageEvent): Point {
    const last = this.points.at(-1);
    if (!event.shift || !last) return this.board.snapped(event.point);
    const [dx, dy] = [event.point[0] - last[0], event.point[1] - last[1]];
    const step = Math.PI / 12;
    const angle = Math.round(Math.atan2(dy, dx) / step) * step;
    const length = Math.hypot(dx, dy);
    return this.board.inside([
      last[0] + Math.cos(angle) * length,
      last[1] + Math.sin(angle) * length,
    ]);
  }

  /** Whether a click here closes the ring. */
  private closes([x, y]: Point): boolean {
    const first = this.points[0];
    if (this.kind !== "polygon" || !first || this.points.length < 3) return false;
    // Around a tiny thing every point is close to the first one.
    const { x0, y0, x1, y1 } = around(this.points);
    const reach = Math.min(this.board.reach(CLOSE), Math.max(x1 - x0, y1 - y0) / 4);
    return Math.hypot(first[0] - x, first[1] - y) <= reach;
  }

  down(event: StageEvent): void {
    this.pressed = event;
    this.pressedAt = performance.now();
    this.before = this.points.length;
    this.placing = false;
    this.free = null;
    if (!this.busy) {
      const [chosen] = this.board.selected;
      const fits = chosen?.kind === "polygon" || chosen?.kind === "mask";
      this.into = event.alt && this.kind === "polygon" && fits ? chosen.id : null;
    }
    if (this.closes(event.point)) return this.finish();
    this.points.push(this.place(event));
  }

  move(event: StageEvent, held: boolean): void {
    if (!held || !this.pressed || !this.busy) return;
    const [x, y] = this.pressed.screen;
    if (this.free === null) {
      if (!this.placing && Math.hypot(event.screen[0] - x, event.screen[1] - y) < 7) return;
      this.placing ||= event.touch && performance.now() - this.pressedAt > RESTS;
      if (this.placing) {
        this.points[this.points.length - 1] = this.board.snapped(event.point);
        return;
      }
      this.free = this.points.length;
    }
    if (this.isStraight) {
      this.points.splice(this.free, Infinity, this.place(event));
      return;
    }
    const gap = this.board.px(3);
    for (const p of event.trail) {
      const [lx, ly] = this.points.at(-1)!;
      if (Math.hypot(p[0] - lx, p[1] - ly) >= gap) this.points.push(this.board.inside(p));
    }
  }

  up(event: StageEvent): void {
    this.pressed = null;
    if (this.free === null) return;
    if (this.isStraight) return this.finish();
    const start = this.free - 1;
    const drawn = simplify(this.points.slice(start), this.board.px(1.2));
    this.points = [...this.points.slice(0, start), ...drawn];
    this.free = null;
    // Coming back to the start closes a ring that was drawn in one go.
    if (this.points.length > 4 && this.closes(event.point)) {
      this.points.pop();
      this.finish();
    } else if (this.board.options.straight && !this.before) {
      this.finish(); // organ after organ, nobody aims at where they began
    }
  }

  double(): void {
    const [a, b] = [this.points.at(-1), this.points.at(-2)];
    if (a && b && Math.hypot(a[0] - b[0], a[1] - b[1]) <= this.board.px(CLOSE)) this.points.pop();
    this.finish();
  }

  finish(): void {
    const { points, board } = this;
    if (points.length < this.least) return;
    const { into } = this;
    this.cancel();
    if (this.kind === "polyline") {
      board.create("polyline", { points });
      return;
    }
    if (areaOfRing(points) < 0.5) return;
    const target = into ? board.shape(into) : undefined;
    if (target?.kind === "polygon") {
      board.apply(
        new Map([[target.id, { ...target.data, rings: [...target.data.rings, points] }]]),
      );
    } else if (target?.kind === "mask" || !board.classFor("polygon")) {
      const { width, height } = board.stage;
      // The same rule as for polygons: around what is there it is a hole, elsewhere it adds.
      const isHole = !!target && contains(target, points[0]!);
      const allowed = isHole ? null : board.allowed?.();
      const drawn: Form | null = allowed
        ? filled(points, allowed, width, height)
        : { kind: "polygon", data: { rings: [points] } };
      if (!drawn) return;
      const left = !target
        ? drawn
        : isHole
          ? cutOut(target, drawn, ["mask"], width, height)
          : join([target, drawn], ["mask"], width, height);
      const mask = left && toMask(left, width, height);
      if (target) board.apply(new Map([[target.id, mask]]));
      else if (mask) board.create("mask", mask);
    } else board.create("polygon", { rings: [points] } as Payloads["polygon"]);
  }

  back(): void {
    this.points.pop();
  }

  release(): void {
    this.points.length = Math.min(this.points.length, this.before);
    this.free = null;
    this.pressed = null;
  }

  cancel(): void {
    this.points = [];
    this.free = null;
    this.pressed = null;
    this.into = null;
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { points, board } = this;
    if (!points.length) return;
    const target = this.into ? board.shape(this.into) : undefined;
    const color = target?.color ?? board.classFor(...this.makes)?.color ?? INK;
    const closing = board.pointer !== null && this.closes(board.pointer);
    const line = points.map((p) => toScreen(view, p));
    const end =
      this.free === null && board.pointer && !closing ? toScreen(view, board.pointer) : null;
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (const p of line) ctx.lineTo(...p);
    if (end) ctx.lineTo(...end);
    if (this.kind === "polygon") {
      ctx.globalAlpha = 0.15;
      ctx.fillStyle = color;
      ctx.fill("evenodd");
      ctx.globalAlpha = 1;
      if (closing) ctx.closePath();
    }
    ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    const all = end ? [...points, toPicture(view, end)] : points;
    const note =
      this.kind === "polyline" && all.length > 1 && board.noteOf("polyline", { points: all });
    if (note)
      drawName(ctx, { kind: "polyline", data: { points: all }, color, name: note }, view, size);
    if (this.free !== null) return;
    points.forEach((p, i) => {
      // The first point closes the ring, so with a finger it is marked as the one to hit.
      const target = board.state.touch && !i && this.kind === "polygon" && points.length > 2;
      const active = i === 0 && (closing || target);
      drawHandle(ctx, view, size.ratio, p, { round: true, active, large: target });
    });
  }
}

/** What a ring encloses of the pixels that can be filled, or null when there are none. */
function filled(ring: Point[], allowed: Uint8Array, width: number, height: number): Form | null {
  const bitmap = new Bitmap(width, height);
  bitmap.allowed = allowed;
  bitmap.fill([ring], 1);
  const data = bitmap.toMask();
  return data && { kind: "mask", data };
}
