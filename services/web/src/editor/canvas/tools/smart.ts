/**
 * Smart select: point at a thing and a model finds its outline. Clicks and boxes are answered
 * one after the other, so somebody who is faster than the model loses nothing.
 */
import { toastError } from "@/ui";
import type { ObjectClass } from "../../types";
import type { Board, Buttons, Tool } from "../board";
import { boundsOf, cutOut, join } from "../convert";
import {
  ACTIVE,
  contains,
  drawMarked,
  INK,
  knowMask,
  toScreen,
  type View,
  visiblePart,
} from "../draw";
import { type Bounds, boxFrom, clamp, overlaps, type Point, type Shape, within } from "../geometry";
import type { StageEvent, StageSize } from "../stage";
import { isIn } from "./smart/logits";
import { type Ask, type Found, type Segmenter, type Subject, wholeOf } from "./smart/segmenter";

const KINDS = ["mask", "polygon", "bbox"] as const;

type Mark = { point: Point; inside: boolean } | { box: Bounds };
/** What is being selected and not a label yet. */
interface Thing {
  owner: ObjectClass;
  marks: Mark[];
  region: Bounds;
  guess: number;
  found: Found | null;
  /** How it was before the last click, for undo. */
  before: Thing | null;
}
type Step =
  | { do: "mark"; mark: Mark; owner: ObjectClass; more: boolean; view: Bounds }
  | { do: "guess" }
  | { do: "give"; owner: ObjectClass }
  | { do: "keep" };

export class SmartTool implements Tool {
  readonly makes = KINDS;
  readonly cursor = "crosshair";
  /** The picture, when scripts may read it. */
  subject: Subject | null = null;
  private thing: Thing | null = null;
  private preview: Found | null = null;
  private pressed: StageEvent | null = null;
  private frame: Bounds | null = null;
  private steps: Step[] = [];
  private working: Promise<void> | null = null;
  /** Where the pointer is, until somebody asked the model about it. */
  private wanted: Point | null = null;
  private hovering = false;
  /** Goes up when everything is given up, so answers that come later are ignored. */
  private round = 0;

  constructor(
    private readonly board: Board,
    readonly segmenter: Segmenter,
  ) {}

  get busy(): boolean {
    return this.thing !== null || this.steps.length > 0 || this.pressed !== null;
  }

  get usesRight(): boolean {
    return this.thing !== null;
  }

  get hint(): string {
    if (this.segmenter.store.getState().phase !== "ready") return "";
    if (this.board.state.touch)
      return this.busy ? "Tap to add a part" : "Tap a thing, or draw a box around it";
    if (!this.thing && !this.steps.length)
      return "Click a thing to select it, or drag a box around it";
    const other = (this.thing?.found?.guesses ?? 1) > 1 ? " Tab tries another size." : "";
    return `Enter keeps it.${other} Click to add a part, Alt+click to take one away`;
  }

  get buttons(): Buttons {
    if (!this.thing && !this.steps.length) return {};
    const other = (this.thing?.found?.guesses ?? 1) > 1 ? { skip: "Another size" } : {};
    return { finish: "Keep", alt: "Take away", ...other };
  }

  get aim(): Point | null {
    return this.frame && this.board.pointer;
  }

  // --- The pointer -----------------------------------------------------------------------------

  down(event: StageEvent): void {
    this.pressed = event;
    this.preview = null;
    this.wanted = null;
  }

  move(event: StageEvent, held: boolean): void {
    if (!held) return this.hover(event.point);
    const { pressed } = this;
    if (!pressed || pressed.alt || pressed.right) return;
    const far = Math.hypot(
      event.screen[0] - pressed.screen[0],
      event.screen[1] - pressed.screen[1],
    );
    if (!this.frame && far < 5) return;
    const box = boxFrom(this.board.inside(pressed.point), this.board.inside(event.point));
    this.frame = { x0: box.x, y0: box.y, x1: box.x + box.w, y1: box.y + box.h };
  }

  up(): void {
    const { pressed, frame, board } = this;
    this.pressed = null;
    this.frame = null;
    if (!pressed || !this.subject) return;
    const owner = board.classFor(...KINDS);
    if (!owner) return;
    const size = (b: Bounds) => Math.min(b.x1 - b.x0, b.y1 - b.y0);
    if (frame && size(frame) < board.px(3)) return;
    const [x, y] = board.inside(pressed.point);
    const inside = !pressed.alt && !pressed.right;
    this.add({
      do: "mark",
      mark: frame ? { box: frame } : { point: [x, y], inside },
      owner,
      more: pressed.shift,
      view: this.region(),
    });
  }

  /** The part of the picture to look at: all of it, or about what is on screen when zoomed in. */
  private region(): Bounds {
    const whole = wholeOf(this.subject!);
    const { width, height } = this.board.stage.host.getBoundingClientRect();
    const seen = visiblePart(this.board.stage.view, width, height);
    const share = Math.max(
      (Math.min(seen.x1, whole.x1) - Math.max(seen.x0, 0)) / whole.x1,
      (Math.min(seen.y1, whole.y1) - Math.max(seen.y0, 0)) / whole.y1,
    );
    // Halves, quarters and so on, moved in steps, so looking around does not mean looking again.
    const parts = 2 ** Math.floor(Math.log2(1 / Math.min(1, Math.max(share, 1 / 1024))));
    const [w, h] = [whole.x1 / parts, whole.y1 / parts];
    if (parts < 2 || Math.min(w, h) < 200) return whole;
    const place = (low: number, high: number, size: number, all: number) => {
      const step = size / 4;
      const start = Math.round(((low + high) / 2 - size / 2) / step) * step;
      return Math.round(Math.max(0, Math.min(all - size, start)));
    };
    const x0 = place(seen.x0, seen.x1, w, whole.x1);
    const y0 = place(seen.y0, seen.y1, h, whole.y1);
    return { x0, y0, x1: Math.round(x0 + w), y1: Math.round(y0 + h) };
  }

  /** A larger part to look at, when a thing is not wholly in this one. */
  private wider({ x0, y0, x1, y1 }: Bounds): Bounds {
    const whole = wholeOf(this.subject!);
    // A house cannot be seen in all of a mosaic, so there it takes a few steps.
    if (typeof this.subject!.source !== "function") return whole;
    const [w, h] = [Math.min(whole.x1, (x1 - x0) * 3), Math.min(whole.y1, (y1 - y0) * 3)];
    const left = Math.round(clamp((x0 + x1 - w) / 2, 0, whole.x1 - w));
    const top = Math.round(clamp((y0 + y1 - h) / 2, 0, whole.y1 - h));
    return { x0: left, y0: top, x1: left + w, y1: top + h };
  }

  /** The model got ready, or quicker: show what is under the pointer. */
  refresh(): void {
    const { pointer } = this.board;
    if (pointer && !this.preview && !this.busy && this.board.tool === this) this.hover(pointer);
  }

  // --- Showing what a click would select ---------------------------------------------------------

  private hover(point: Point): void {
    const { quick, phase } = this.segmenter.store.getState();
    const { width, height } = this.board.stage;
    const outside = point[0] < 0 || point[1] < 0 || point[0] > width || point[1] > height;
    const own = this.thing && !this.isElsewhere(point);
    if (outside || own || !quick || phase !== "ready" || this.steps.length || !this.subject) {
      this.preview = null;
      this.wanted = null;
      return;
    }
    this.wanted = point;
    if (!this.hovering) void this.follow();
  }

  /** Asks about the latest place of the pointer. Places in between are left out. */
  private async follow(): Promise<void> {
    this.hovering = true;
    try {
      while (this.wanted && this.subject) {
        const point = this.wanted;
        this.wanted = null;
        const { round, subject } = this;
        const owner = this.board.classFor(...KINDS);
        if (!owner) return;
        const found = await this.ask(subject, owner, [{ point, inside: true }], this.region(), 0);
        if (round !== this.round || this.steps.length || this.pressed) this.preview = null;
        else if (!this.board.pointer) this.preview = null;
        else this.preview = found;
        this.board.stage.redraw("overlay");
      }
    } catch {
      this.preview = null; // a click will say what is wrong
    } finally {
      this.hovering = false;
    }
  }

  // --- Selecting ---------------------------------------------------------------------------------

  private add(step: Step): void {
    this.steps.push(step);
    this.preview = null;
    this.wanted = null;
    this.working ??= this.work().finally(() => {
      this.working = null;
    });
  }

  private async work(): Promise<void> {
    for (let step = this.steps[0]; step; step = this.steps[0]) {
      const { round } = this;
      try {
        await this.take(step);
      } catch (error) {
        if (round === this.round) this.cancel();
        if (this.segmenter.store.getState().phase === "ready") toastError(error);
      }
      // Undo and Escape may have changed the list in the meantime.
      if (this.steps[0] === step) this.steps.shift();
      this.board.tell();
    }
  }

  private async take(step: Step): Promise<void> {
    if (step.do === "keep") return this.keep();
    if (step.do === "guess") {
      if (this.thing) await this.look({ ...this.thing, guess: this.thing.guess + 1 });
      return;
    }
    if (step.do === "give") {
      const { thing } = this;
      if (!thing?.found) return;
      const next = { ...thing, owner: step.owner };
      if (step.owner.kinds.includes(thing.found.kind)) this.thing = next;
      else await this.look(next); // a class for boxes has no place for an outline
      return;
    }
    const { mark, owner, view } = step;
    if (this.thing && !step.more && this.startsAnother(mark)) this.keep();
    if (!this.thing && "point" in mark && !mark.inside) return;
    const thing = this.thing ?? {
      owner,
      marks: [],
      region: view,
      guess: 0,
      found: null,
      before: null,
    };
    const marks = [...thing.marks, mark];
    // Something that is only partly in view was looked at from too close.
    let { region } = thing;
    while (!fits(mark, region) && !isAll(region, this.subject!)) region = this.wider(region);
    await this.look({ ...thing, marks, region, guess: 0, before: this.thing });
  }

  /** Asks the model, and shows its answer. */
  private async look(thing: Thing): Promise<void> {
    const { round, subject } = this;
    if (!subject) return;
    let { region } = thing;
    const find = async (marks: Mark[]) => {
      let seen = await this.ask(subject, thing.owner, marks, region, thing.guess);
      for (let i = 0; seen?.isCutOff && !isAll(region, subject) && i < 2; i++) {
        region = this.wider(region);
        seen = await this.ask(subject, thing.owner, marks, region, thing.guess);
      }
      return seen;
    };
    // The model does not know what it said before, so a correction tells it with a box. When that
    // makes it ignore a click, the clicks alone count.
    const known = thing.before?.found && boundsOf(thing.before.found);
    const isCorrection = !!known && thing.marks.every((m) => "point" in m && fits(m, known));
    let found = isCorrection ? await find([{ box: known }, ...thing.marks]) : null;
    if (!found?.agrees) found = await find(thing.marks);
    const last = thing.marks.at(-1);
    const isStubborn =
      found?.agrees === false && !!thing.before?.found && !!last && "point" in last;
    if (isStubborn) found = (await this.patch(thing.before!.found!, last, find, subject)) ?? found;
    if (round !== this.round) return;
    if (found) this.thing = { ...thing, region, found, guess: thing.guess % found.guesses };
    this.board.stage.redraw("overlay");
    if (!found || isStubborn || !this.segmenter.store.getState().sharp) return;
    const shown = this.thing;
    const finer = await this.lookCloser(subject, thing, found);
    if (!finer || !shown || this.thing !== shown) return;
    shown.found = finer;
    this.board.stage.redraw("overlay");
  }

  /** When the model does not follow a click, what lies there on its own is added or cut out. */
  private async patch(
    known: Found,
    { point, inside }: { point: Point; inside: boolean },
    find: (marks: Mark[]) => Promise<Found | null>,
    { width, height }: Subject,
  ): Promise<Found | null> {
    const part = await find([{ point, inside: true }]);
    if (!part) return null;
    const kinds = [known.kind];
    const shape = inside
      ? join([known, part], kinds, width, height)
      : cutOut(known, part, kinds, width, height);
    // Cutting must not take away what somebody pointed at before.
    const isWhole = (this.thing?.marks ?? []).every(
      (m) => !("point" in m) || !m.inside || contains(shape as Shape, m.point),
    );
    if (!shape || !isWhole) return null;
    return { ...known, ...shape, outline: [], guesses: 1 } as unknown as Found;
  }

  /**
   * The model sees 256 by 256 cells, so a thing that is small in the picture gets rough edges.
   * Looking again at only the part around it makes them as fine as the picture is.
   */
  private async lookCloser(subject: Subject, thing: Thing, found: Found): Promise<Found | null> {
    const { width, height } = subject;
    const { x0, y0, x1, y1 } = boundsOf(found);
    const side = Math.max(x1 - x0, y1 - y0) * 1.5;
    const { region } = found;
    if (side < 8 || side > Math.max(region.x1 - region.x0, region.y1 - region.y0) * 0.7)
      return null;
    const around = (low: number, high: number, all: number): [number, number] => {
      const size = Math.min(all, Math.ceil(Math.max(side, 128)));
      const start = Math.round(Math.max(0, Math.min(all - size, (low + high - size) / 2)));
      return [start, start + size];
    };
    const [left, right] = around(x0, x1, width);
    const [top, bottom] = around(y0, y1, height);
    const box = { x0, y0, x1, y1 };
    const marks = thing.marks.some((m) => "box" in m) ? thing.marks : [{ box }, ...thing.marks];
    const close = { x0: left, y0: top, x1: right, y1: bottom };
    const finer = await this.ask(subject, thing.owner, marks, close, "closer");
    if (!finer?.agrees) return null;
    return { ...finer, reach: found.reach, region: found.region, guesses: found.guesses };
  }

  private async ask(
    subject: Subject,
    owner: ObjectClass,
    marks: Mark[],
    region: Bounds,
    guess: number | "closer",
  ): Promise<Found | null> {
    const ask: Ask = { points: [], box: null, region, guess, kind: "bbox" };
    const points: Ask["points"][number][] = [];
    // A box says more than the clicks before it.
    for (const mark of marks.slice(
      Math.max(
        0,
        marks.findLastIndex((m) => "box" in m),
      ),
    )) {
      if ("box" in mark) ask.box = mark.box;
      else points.push([...mark.point, mark.inside]);
    }
    ask.kind = KINDS.find((kind) => owner.kinds.includes(kind))!;
    const found = await this.segmenter.find(subject, { ...ask, points });
    if (found?.kind === "mask" && found.outline.length) knowMask(found.data, found.outline);
    return found;
  }

  /** Whether a click here is about something else than what is selected. */
  private isElsewhere(point: Point): boolean {
    const found = this.thing?.found;
    if (!found) return false;
    if (found.reach) return !isIn(found.reach, point, found.region);
    const { x0, y0, x1, y1 } = boundsOf(found);
    const margin = Math.max(this.board.px(24), Math.max(x1 - x0, y1 - y0) / 4);
    const [x, y] = point;
    return x < x0 - margin || x > x1 + margin || y < y0 - margin || y > y1 + margin;
  }

  private startsAnother(mark: Mark): boolean {
    const found = this.thing?.found;
    if (!found) return false;
    if ("point" in mark) return mark.inside && this.isElsewhere(mark.point);
    // A box around what is selected so far is about the same thing.
    const bounds = boundsOf(found);
    const grown = this.board.px(8);
    const { x0, y0, x1, y1 } = mark.box;
    const around = { x0: x0 - grown, y0: y0 - grown, x1: x1 + grown, y1: y1 + grown };
    return !within(bounds, around) || !overlaps(bounds, mark.box);
  }

  private keep(): void {
    const { thing } = this;
    this.thing = null;
    if (thing?.found) this.board.create(thing.found.kind, thing.found.data, thing.owner);
  }

  release(): void {
    this.pressed = null;
    this.frame = null;
  }

  finish(): void {
    if (this.thing || this.steps.length) this.add({ do: "keep" });
  }

  async settle(): Promise<null> {
    this.preview = null;
    this.finish();
    await this.working;
    return null;
  }

  give(owner: ObjectClass): boolean {
    if (!this.thing && !this.steps.length) return false;
    if (!KINDS.some((kind) => owner.kinds.includes(kind))) return false;
    this.add({ do: "give", owner });
    return true;
  }

  /** Tab: the same place, but a smaller or a larger thing. */
  skip(): void {
    if (this.thing) this.add({ do: "guess" });
  }

  back(): void {
    if (this.steps.length > 1) {
      this.steps.pop();
      return;
    }
    // A click that is not answered yet is the last one.
    const isWaiting = this.steps.length > 0;
    this.round += 1;
    this.steps = [];
    const { thing } = this;
    if (!isWaiting) this.thing = thing?.before ? { ...thing.before, owner: thing.owner } : null;
  }

  cancel(): void {
    this.round += 1;
    this.steps = [];
    this.thing = null;
    this.preview = null;
    this.wanted = null;
    this.pressed = null;
    this.frame = null;
  }

  // --- Drawing -----------------------------------------------------------------------------------

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { board, thing, preview } = this;
    const { fill } = board.state.look;
    const show = (found: Found, owner: ObjectClass, selected: boolean) => {
      const shape = { id: "", color: owner.color, name: owner.name, ...found } as unknown as Shape;
      const strength = (found.kind === "mask" ? 3 : 1) * fill + (selected ? 0 : 0.06);
      drawMarked(ctx, shape, view, size.ratio, { selected, fill: strength });
    };
    const owner = board.classFor(...KINDS);
    if (preview && owner && board.pointer) show(preview, owner, false);
    if (thing?.found) show(thing.found, thing.owner, true);
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    if (this.frame) drawFrame(ctx, view, this.frame, owner?.color ?? INK);
    const waiting = this.steps.flatMap((s) => (s.do === "mark" ? [s.mark] : []));
    for (const mark of new Set([...(thing?.marks ?? []), ...waiting])) {
      if ("point" in mark) drawPoint(ctx, toScreen(view, mark.point), mark.inside);
      else if (!thing?.found) drawFrame(ctx, view, mark.box, owner?.color ?? INK);
    }
  }
}

const isAll = ({ x0, y0, x1, y1 }: Bounds, { width, height }: Subject): boolean =>
  x0 <= 0 && y0 <= 0 && x1 >= width && y1 >= height;

function fits(mark: Mark, region: Bounds): boolean {
  if ("box" in mark) return within(mark.box, region);
  const [x, y] = mark.point;
  return within({ x0: x, y0: y, x1: x, y1: y }, region);
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  view: View,
  { x0, y0, x1, y1 }: Bounds,
  color: string,
): void {
  const [x, y] = toScreen(view, [x0, y0]);
  const [w, h] = [(x1 - x0) * view.scale, (y1 - y0) * view.scale * (view.tall ?? 1)];
  for (const [style, width] of [
    ["rgb(255 255 255 / 0.9)", 3.5],
    [color, 1.5],
  ] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.strokeRect(x, y, w, h);
  }
}

/** Where somebody clicked: a plus for "this too", a minus for "not this". */
function drawPoint(ctx: CanvasRenderingContext2D, [x, y]: Point, inside: boolean): void {
  ctx.beginPath();
  ctx.arc(x, y, 6.5, 0, 7);
  ctx.fillStyle = inside ? ACTIVE : INK;
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.5;
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x - 3, y);
  ctx.lineTo(x + 3, y);
  if (inside) {
    ctx.moveTo(x, y - 3);
    ctx.lineTo(x, y + 3);
  }
  ctx.stroke();
}
