/**
 * Smart select in a scan, with a model that sees all slices at once: point at a thing in any plane,
 * and it is outlined wherever it goes. What the model says is a suggestion from the first click on,
 * so it shows in every plane and is saved like everything else. Each further click corrects it.
 */
import { toastError } from "@/ui";
import type { Board, Buttons, Tool } from "../canvas/board";
import { toPolygon } from "../canvas/convert";
import { ACTIVE, INK, toScreen, type View } from "../canvas/draw";
import type { Point, ShapeData } from "../canvas/geometry";
import type { StageEvent, StageSize } from "../canvas/stage";
import { drawPoint } from "../canvas/tools/smart";
import type { Keyframe, Label, ObjectClass } from "../types";
import type { Mark, OpenScan, Solid } from "./openScan";
import type { Place } from "./planes";
import { trackOf } from "./stack";

const KINDS = ["mask", "polygon"] as const;
const FAR = 5; // pixels on the screen, from which on a click is a drag
const CLOSED = 14; // pixels between both ends of a line that goes around something

/** What is being outlined. */
interface Thing {
  /** The suggestion, once the model found something. */
  id: string | null;
  owner: ObjectClass;
  /** Empty once it was given up. */
  marks: Mark[];
}

export class WholeTool implements Tool {
  readonly makes = KINDS;
  readonly cursor = "crosshair";
  private thing: Thing | null = null;
  private pressed: StageEvent | null = null;
  /** Where the pointer went since it was pressed, once that is far enough to be a drag. */
  private line: Point[] | null = null;
  /** Everything that somebody asked for, one after the other. */
  private working: Promise<void> = Promise.resolve();
  /** What each slice became, so that those that did not change stay what they are. */
  private readonly made = new WeakMap<object, Keyframe>();

  constructor(
    private readonly board: Board,
    readonly scan: OpenScan,
    /** The slice that is on the screen. */
    private readonly at: () => number,
  ) {}

  get busy(): boolean {
    return this.thing !== null || this.pressed !== null;
  }

  get usesRight(): boolean {
    return this.thing !== null;
  }

  get hint(): string {
    if (this.board.state.touch)
      return this.thing
        ? "Tap where something is missing"
        : "Tap a thing to outline it on all slices";
    return this.thing
      ? "Enter takes it. Click where something is missing, Alt+click where it goes too far"
      : "Click a thing to outline it on all slices, drag a box around it, or Shift+drag along it";
  }

  get buttons(): Buttons {
    return this.thing ? { finish: "Take it", alt: "Take away" } : {};
  }

  get aim(): Point | null {
    return this.line && this.board.pointer;
  }

  // --- The pointer -----------------------------------------------------------------------------

  down(event: StageEvent): void {
    this.pressed = event;
    this.line = null;
  }

  move(event: StageEvent, held: boolean): void {
    const { pressed } = this;
    if (!held || !pressed) return;
    const [x, y] = [event.screen[0] - pressed.screen[0], event.screen[1] - pressed.screen[1]];
    if (!this.line && Math.hypot(x, y) < FAR) return;
    this.line ??= [this.board.inside(pressed.point)];
    this.line.push(this.board.inside(event.point));
  }

  up(): void {
    const { pressed, line, board } = this;
    this.release();
    if (!pressed) return;
    const inside = !pressed.alt && !pressed.right;
    const n = this.at();
    const places = (points: readonly Point[]) =>
      points.map(([x, y]): [number, number, number] => [x, y, n]);
    if (!line) return this.point([...board.inside(pressed.point), n + 0.5], !inside);
    const [from, to] = [line[0]!, line.at(-1)!];
    if (!pressed.shift) {
      if (Math.min(Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1])) < board.px(3)) return;
      return this.add({ kind: "box", places: places([from, to]), inside });
    }
    const isRing = line.length > 8 && Math.hypot(to[0] - from[0], to[1] - from[1]) < board.px(CLOSED); // biome-ignore format: one line
    this.add({ kind: isRing ? "lasso" : "stroke", places: places(line), inside });
  }

  /** Somebody clicked at a place, in any plane. */
  point([x, y, z]: Place, isOutside = false): void {
    const inside = !isOutside && !this.board.state.alt;
    this.add({ kind: "point", places: [[x, y, Math.floor(z)]], inside });
    this.board.tell();
  }

  // --- Outlining ---------------------------------------------------------------------------------

  private add(mark: Mark): void {
    if (!this.thing) {
      const owner = this.board.classFor(...KINDS);
      if (!owner || !mark.inside) return;
      this.thing = { id: null, owner, marks: [] };
    }
    const { thing } = this;
    thing.marks = [...thing.marks, mark];
    this.next(thing, async () => {
      try {
        this.show(thing, await this.scan.mark(mark));
      } catch (error) {
        thing.marks = thing.marks.filter((m) => m !== mark);
        if (!thing.marks.length && this.thing === thing) this.thing = null;
        toastError(error);
      }
    });
  }

  private next(thing: Thing, step: () => Promise<void>): void {
    this.working = this.working.then(async () => {
      if (!thing.marks.length) return; // given up in the meantime
      await step();
      this.board.tell();
    });
  }

  /** Puts what the model said on all slices. */
  private show(thing: Thing, solid: Solid): void {
    if (!thing.marks.length) return;
    const { session } = this.board;
    const kind = KINDS.find((k) => thing.owner.kinds.includes(k))!;
    const slices = new Map<number, Keyframe>();
    for (const [frame, mask] of solid) {
      const shape = kind === "mask" ? mask : toPolygon({ kind: "mask", data: mask }, 0.7);
      if (!shape) continue;
      if (!this.made.has(mask)) this.made.set(mask, { frame, shape, computed: "model" });
      slices.set(frame, this.made.get(mask)!);
    }
    const data = trackOf(slices);
    if (!data) {
      if (thing.id) session.remove([thing.id]);
      thing.id = null;
      return;
    }
    const one = { kind, data: slices.values().next().value!.shape as ShapeData, score: null };
    thing.id ??= this.board.suggest([one], thing.owner, false)[0]!;
    const label = session.state.labels.get(thing.id);
    if (label) session.goOn([{ ...label, kind, data } as Label]);
  }

  /** The thing is done with. Another one comes next. */
  private leave(): Thing | null {
    const { thing } = this;
    this.release();
    this.thing = null;
    return thing;
  }

  release(): void {
    this.pressed = null;
    this.line = null;
  }

  /** Enter: it is right. */
  finish(): void {
    const thing = this.leave();
    if (!thing) return;
    this.next(thing, async () => {
      void this.scan.clear();
      if (!thing.id) return;
      this.board.session.confirm([thing.id]);
      this.board.session.select([thing.id]);
    });
  }

  /** What was found stays as a suggestion when something else comes next. */
  async settle(): Promise<null> {
    const thing = this.leave();
    if (thing) this.next(thing, async () => void this.scan.clear());
    await this.working;
    return null;
  }

  cancel(): void {
    const thing = this.leave();
    // Who leaves the task gives up nothing. What was found is there as a suggestion.
    if (!thing || !this.board.stage.host.isConnected) return;
    thing.marks = [];
    void this.scan.clear();
    if (thing.id) this.board.session.remove([thing.id]);
  }

  /** Undo takes back what somebody pointed at last. */
  back(): void {
    const { thing } = this;
    if (!thing) return;
    if (thing.marks.length < 2) return this.cancel();
    thing.marks = thing.marks.slice(0, -1);
    this.next(thing, async () => {
      try {
        this.show(thing, await this.scan.undo());
      } catch (error) {
        toastError(error);
      }
    });
  }

  give(owner: ObjectClass): boolean {
    const { thing } = this;
    const kind = KINDS.find((k) => thing?.owner.kinds.includes(k));
    // A class that takes only outlines has no place for a mask. It gets the next thing.
    if (!thing || KINDS.find((k) => owner.kinds.includes(k)) !== kind) return false;
    thing.owner = owner;
    this.next(thing, async () => {
      if (!thing.id) return;
      const { session } = this.board;
      session.amend(() => session.reclass([thing.id!], owner.id));
    });
    return true;
  }

  // --- Drawing -----------------------------------------------------------------------------------

  paint(ctx: CanvasRenderingContext2D, view: View, { ratio }: StageSize): void {
    const n = this.at();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const { line, pressed } = this;
    const now: Mark[] = [];
    if (line && pressed) {
      const places = (pressed.shift ? line : [line[0]!, line.at(-1)!]).map(([x, y]): [number, number, number] => [x, y, n]); // biome-ignore format: one line
      const inside = !pressed.alt && !pressed.right;
      now.push({ kind: pressed.shift ? "stroke" : "box", places, inside });
    }
    for (const mark of [...(this.thing?.marks ?? []), ...now]) {
      if (mark.places[0]![2] !== n) continue;
      const points = mark.places.map(([x, y]) => toScreen(view, [x, y]));
      if (mark.kind === "point") drawPoint(ctx, points[0]!, !!mark.inside);
      else drawLine(ctx, points, mark);
    }
  }
}

function drawLine(ctx: CanvasRenderingContext2D, points: Point[], { kind, inside }: Mark): void {
  ctx.beginPath();
  if (kind === "box") {
    const [[x0, y0], [x1, y1]] = points as [Point, Point];
    ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
  } else {
    for (const [x, y] of points) ctx.lineTo(x, y);
    if (kind === "lasso") ctx.closePath();
  }
  ctx.lineJoin = "round";
  for (const [style, width] of [
    ["rgb(255 255 255 / 0.9)", 3.5],
    [inside ? ACTIVE : INK, 1.5],
  ] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.stroke();
  }
}
