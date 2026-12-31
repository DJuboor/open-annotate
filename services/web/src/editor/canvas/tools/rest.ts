/**
 * Find the rest: with one thing marked, a model shows everything else in the picture that looks
 * like it. Nothing is a label until somebody keeps it, and how much is shown changes at once,
 * because the model said about each place how much it is like the example.
 */
import { createStore } from "zustand/vanilla";
import { messageOf, toast, toastError } from "@/ui";
import type { ObjectClass } from "../../types";
import type { Board, Tool, ToolName } from "../board";
import { type AreaKind, boundsOf, type Form, isArea } from "../convert";
import { contains, drawMarked, drawShapes, formOf, type View } from "../draw";
import type { Point, Shape } from "../geometry";
import type { StageEvent, StageSize } from "../stage";
import type { Candidate, Finder, Wanted } from "./smart/finder";
import { type Segmenter, type Subject, wholeOf } from "./smart/segmenter";

const KINDS: readonly AreaKind[] = ["mask", "polygon", "bbox"];
const MOST_EXAMPLES = 20;
const FLASH = 260; // ms that something new is brighter

/** What the card shows. */
export interface Rest {
  owner: ObjectClass;
  /** There was no label yet, so the name of the class had to do. */
  byName: boolean;
  phase: "looking" | "done" | "failed";
  error: string | null;
  /** Everything the model found, the most alike first. */
  found: readonly Candidate[];
  /** How many of them are shown, without what somebody clicked. */
  count: number;
  /** Clicked: true is wanted, false is not, whatever the slider says. */
  picked: ReadonlyMap<number, boolean>;
  /** Somebody wanted to keep everything before all of it was there, so that comes at the end. */
  isKept: boolean;
}

const isShown = ({ count, picked }: Rest, i: number): boolean => picked.get(i) ?? i < count;

/** What is kept when somebody says so now. */
export const shownOf = (rest: Rest): Candidate[] =>
  rest.found.filter(({ form }, i) => form && isShown(rest, i));

export class RestTool implements Tool {
  readonly makes = [];
  readonly passing = true;
  readonly store = createStore<{ rest: Rest | null }>()(() => ({ rest: null }));
  /** The picture on screen, or the frame of a video. */
  look: () => Subject | null = () => null;
  finder: Finder | null = null;
  /** Finds the outline of what the finder did not see, when somebody clicks it. */
  segmenter: Segmenter | null = null;

  /** What the search is about. */
  private subject: Subject | null = null;
  /** Goes up with every search, so answers that come later are ignored. */
  private round = 0;
  private before: ToolName = "select";
  private kind: AreaKind = "bbox";
  private pressed: StageEvent | null = null;
  private hovered: number | null = null;
  /** Somebody used the slider, so what comes in does not move it any more. */
  private moved = false;
  /** The search, until it has found everything or did not work. */
  private searching: Promise<void> = Promise.resolve();
  /** How many of what was found are from the model. The others were clicked. */
  private foundByModel = 0;
  /** The shapes on the canvas, by candidate, and when each was shown first. */
  private shapes = new Map<Candidate, { shape: Shape; since: number }>();

  constructor(private readonly board: Board) {}

  private get rest(): Rest | null {
    return this.store.getState().rest;
  }
  private set(part: Partial<Rest>): void {
    if (this.rest) this.store.setState({ rest: { ...this.rest, ...part } });
    this.board.tell();
  }

  get busy(): boolean {
    return this.rest !== null;
  }
  get cursor(): string {
    return this.hovered === null ? "crosshair" : "pointer";
  }
  /** The card says it. */
  readonly hint = "";

  // --- Searching ---------------------------------------------------------------------------------

  /** Looks for more of what is selected, or else of the active class. */
  async start(): Promise<void> {
    const { board, finder } = this;
    const { session } = board;
    if (!finder || session.state.readOnly || this.rest) return;
    const subject = this.look();
    if (!subject) return;
    this.subject = subject;
    await board.tool.settle?.(); // what is being drawn is the example
    const areas = board.shapes.filter((s) => s.look !== "ghost" && isArea(s.kind));
    const { labels, selected, activeClass, workspace } = session.state;
    const classOf = (shape?: Shape) => shape && labels.get(shape.id)?.class_id;
    const first = areas.find((s) => selected.has(s.id));
    const owner = workspace.label_schema.classes?.find(
      (c) => c.id === (classOf(first) ?? activeClass),
    );
    const fitting = KINDS.filter((kind) => owner?.kinds.includes(kind));
    if (!owner || !fitting.length)
      return void toast("Choose a label or a class with a shape. Then this finds more like it");
    const own = areas.filter((s) => classOf(s) === owner.id);
    const examples = (first ? own.filter((s) => selected.has(s.id)) : own).slice(-MOST_EXAMPLES);
    const like = examples.at(-1);
    this.kind =
      like && isArea(like.kind) && fitting.includes(like.kind)
        ? like.kind
        : (KINDS.find((kind) => kind === owner.kinds.find((k) => isArea(k))) ?? fitting[0]!);
    const boxes = own.flatMap((s) => (s.kind === "bbox" && s.data.r ? [s.data] : []));
    const turned = like?.kind === "bbox" ? (like.data.r ? like.data : null) : (boxes[0] ?? null);

    this.round += 1;
    session.store.setState({ activeClass: owner.id }); // more of it is drawn next, if any
    if (board.tool.makes.length) board.toolFor(owner.id); // the one before may not draw it
    this.before = board.state.tool;
    this.shapes.clear();
    session.select([]);
    board.pickTool("rest");
    board.stage.host.focus({ preventScroll: true }); // so that Enter keeps what is found
    const rest: Rest = {
      owner,
      byName: !examples.length,
      phase: "looking",
      error: null,
      found: [],
      count: 0,
      picked: new Map(),
      isKept: false,
    };
    this.store.setState({ rest });
    this.moved = false;
    this.foundByModel = 0;
    board.tell();
    this.searching = this.search(finder, subject, {
      classId: owner.id,
      name: owner.name,
      examples: examples as Form[],
      same: own.map(boundsOf),
      others: areas.filter((s) => !own.includes(s)).map(boundsOf),
      kind: this.kind,
      turned: this.kind === "bbox" ? turned : null,
    });
    await this.searching;
  }

  private async search(finder: Finder, subject: Subject, wanted: Wanted): Promise<void> {
    const { round } = this;
    try {
      for await (const now of finder.find(subject, wanted)) {
        if (round !== this.round) return;
        this.show(now);
      }
      if (round !== this.round) return;
      this.set({ phase: "done" });
      if (this.rest?.isKept) this.keep(true);
    } catch (error) {
      if (round !== this.round) return;
      this.set({ phase: "failed", error: messageOf(error), isKept: false });
    }
  }

  private show(found: Candidate[]): void {
    const added = this.rest!.found.slice(this.foundByModel); // by clicks, while outlines came in
    this.foundByModel = found.length;
    const sure = found.filter((c) => c.score >= 0.5).length;
    this.set({ found: [...found, ...added], ...(!this.moved && { count: sure }) });
  }

  /** The slider. */
  setCount(count: number): void {
    this.moved = true;
    this.set({ count });
  }

  // --- Clicking ----------------------------------------------------------------------------------

  private shapeOf(candidate: Candidate): Shape | null {
    const { form } = candidate;
    const { rest } = this;
    if (!form || !rest) return null;
    const known = this.shapes.get(candidate);
    if (known) return known.shape;
    const { color, name } = rest.owner;
    const shape = { id: "", ...form, color, name, look: "dashed" } as Shape;
    this.shapes.set(candidate, { shape, since: performance.now() });
    return shape;
  }

  /** What lies under a point: what is shown comes before what could be. */
  private at(point: Point): number | null {
    const { rest } = this;
    if (!rest) return null;
    let best: { i: number; rank: number } | null = null;
    for (const [i, candidate] of rest.found.entries()) {
      const { x0, y0, x1, y1 } = candidate.box;
      const reach = this.board.px(this.board.state.touch ? 10 : 2);
      const [x, y] = point;
      if (x < x0 - reach || x > x1 + reach || y < y0 - reach || y > y1 + reach) continue;
      const shape = this.shapeOf(candidate);
      const isSmall = Math.min(x1 - x0, y1 - y0) < this.board.px(20);
      if (!shape || !(isSmall || contains(shape, point))) continue;
      const rank = formOf(shape).area + (isShown(rest, i) ? 0 : 1e12);
      if (rank < (best?.rank ?? Infinity)) best = { i, rank };
    }
    return best?.i ?? null;
  }

  down(event: StageEvent): void {
    this.pressed = event;
  }
  move(event: StageEvent, held: boolean): void {
    if (!held) this.hovered = this.at(event.point);
  }
  up(event: StageEvent): void {
    const { pressed, rest } = this;
    this.pressed = null;
    if (!pressed || !rest || rest.phase === "failed") return;
    const far = Math.hypot(
      event.screen[0] - pressed.screen[0],
      event.screen[1] - pressed.screen[1],
    );
    if (far > 8) return;
    const i = this.at(pressed.point);
    if (i === null) void this.add(pressed.point);
    else this.pick(i, !isShown(rest, i));
  }

  private pick(i: number, isWanted: boolean): void {
    const picked = new Map(this.rest!.picked);
    picked.delete(i); // so that the last click is the last one in the list
    this.set({ picked: picked.set(i, isWanted) });
  }

  /** Something the model did not find: ask what is there. */
  private async add(point: Point): Promise<void> {
    const { subject, segmenter, round, kind } = this;
    if (!subject || !segmenter) return;
    try {
      const [x, y] = point;
      const region = subject.seen?.() ?? wholeOf(subject);
      const points = [[x, y, true] as const];
      const form = await segmenter.find(subject, { points, box: null, region, kind, guess: 0 });
      const { rest } = this;
      if (!form || !rest || round !== this.round) return;
      const one: Candidate = { box: boundsOf(form), score: 1, form };
      const found = [...rest.found, one];
      this.set({ found });
      this.pick(found.length - 1, true);
    } catch (error) {
      toastError(error);
    }
  }

  release(): void {
    this.pressed = null;
  }

  // --- The end -----------------------------------------------------------------------------------

  /** Everything that is shown becomes labels, in one step to undo. */
  keep(isChecked: boolean): string[] {
    const { rest, board } = this;
    if (!rest) return [];
    const kept = shownOf(rest).map(({ form, score }) => ({ ...form!, score }));
    this.round += 1;
    this.store.setState({ rest: null });
    const ids = board.suggest(kept, rest.owner, isChecked);
    this.leave();
    return ids;
  }

  private leave(): void {
    this.hovered = null;
    this.shapes.clear();
    if (this.board.tool === this) this.board.pickTool(this.before);
  }

  finish(): void {
    if (this.rest?.phase === "looking") this.set({ isKept: true });
    else if (this.rest?.phase === "failed") this.cancel();
    else this.keep(true);
  }

  /** Somebody goes on with something else. Unless they said before that all of these are right. */
  async settle(): Promise<string | null> {
    if (this.rest?.isKept) await this.searching;
    else this.keep(false);
    return this.rest?.error ?? null;
  }

  cancel(): void {
    this.round += 1;
    this.store.setState({ rest: null });
    this.leave();
  }

  /** Takes back the last click. */
  back(): void {
    const { rest } = this;
    const last = rest && [...rest.picked.keys()].at(-1);
    if (last === undefined || last === null) return;
    const picked = new Map(rest!.picked);
    picked.delete(last);
    this.set({ picked });
  }

  // --- Drawing -----------------------------------------------------------------------------------

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { rest, board } = this;
    if (!rest) return;
    const { look } = board.state;
    const now = performance.now();
    const shown = shownOf(rest).flatMap((c) => this.shapeOf(c) ?? []);
    drawShapes(ctx, shown, view, size, { ...look, names: false });
    // What just came in lights up for a moment, so people see how much there is.
    let isNew = false;
    for (const candidate of shownOf(rest)) {
      const known = this.shapes.get(candidate);
      const left = known ? 1 - (now - known.since) / FLASH : 0;
      if (!known || left <= 0) continue;
      isNew = true;
      drawMarked(ctx, known.shape, view, size.ratio, { selected: true, fill: 0.5 * left });
    }
    if (isNew) board.stage.redraw("overlay");
    const under = this.hovered === null || !board.pointer ? null : rest.found[this.hovered];
    const shape = under && this.shapeOf(under);
    if (shape) drawMarked(ctx, shape, view, size.ratio, { selected: true, fill: look.fill });
  }
}
