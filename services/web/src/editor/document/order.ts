/** Reading order: which block comes after which, kept as relations between labels. */
import type { Board, Tool } from "../canvas/board";
import { ACTIVE, drawArrow, formOf, isDark, toScreen, type View } from "../canvas/draw";
import type { Shape } from "../canvas/geometry";
import type { StageEvent, StageSize } from "../canvas/stage";
import type { Draft } from "../session";
import type { Label, LabelSchema, Labels, RelationType } from "../types";
import { newId } from "../types";

/** The relation that orders a page. */
export const orderRelation = (schema: LabelSchema): RelationType | undefined =>
  schema.relations?.find((r) => r.means === "order");

type Link = Extract<Label, { kind: "relation" }>;

export function linksOf(labels: Iterable<Label>, type: string): Link[] {
  return [...labels].filter((l) => l.kind === "relation" && l.class_id === type) as Link[];
}

/** What is read after each other, one list for each chain of links. */
export function chainsOf(links: readonly Link[]): string[][] {
  const next = new Map<string, string>();
  const targets = new Set<string>();
  for (const { data } of links) {
    if (!next.has(data.source)) next.set(data.source, data.target);
    targets.add(data.target);
  }
  const seen = new Set<string>();
  const walk = (start: string) => {
    const chain: string[] = [];
    for (let id: string | undefined = start; id && !seen.has(id); id = next.get(id)) {
      seen.add(id);
      chain.push(id);
    }
    return chain;
  };
  const starts = [...next.keys()].filter((id) => !targets.has(id)).map(walk);
  const circles = [...next.keys()].map(walk); // which have no start
  return [...starts, ...circles].filter((chain) => chain.length);
}

/** The number of each label in its chain, starting at 1. */
export function stepsOf(links: readonly Link[]): Map<string, number> {
  return new Map(chainsOf(links).flatMap((chain) => chain.map((id, at) => [id, at + 1] as const)));
}

/**
 * Puts one label after another. Each has one before and one after it, so links that say
 * something else go. Returns false when the second comes earlier in the same chain.
 */
export function follow(
  draft: Draft,
  labels: Labels,
  type: string,
  before: string,
  after: string,
  source: Label["source"] = "human",
): boolean {
  const links = linksOf(labels.values(), type);
  const next = new Map(links.map(({ data }) => [data.source, data.target]));
  const seen = new Set<string>();
  for (let id: string | undefined = after; id && !seen.has(id); id = next.get(id)) {
    if (id === before) return false;
    seen.add(id);
  }
  if (next.get(before) === after) return true;
  for (const { id, data } of links)
    if (data.source === before || data.target === after) draft.remove(id);
  draft.put({
    id: newId(),
    class_id: type,
    kind: "relation",
    data: { source: before, target: after },
    attributes: {},
    source,
    confidence: null,
    edited: false,
  });
  return true;
}

/** Click the blocks one after the other. */
export class OrderTool implements Tool {
  readonly makes = [];
  readonly cursor = "pointer";
  private trail: string[] = [];
  private undoing = false;

  constructor(
    private readonly board: Board,
    readonly type: RelationType,
  ) {}

  /** The block that the next one comes after. Undo may have taken back the last clicks. */
  get last(): string | undefined {
    const { labels } = this.board.session.state;
    const linked = (from: string, to: string) =>
      linksOf(labels.values(), this.type.id).some(
        ({ data }) => data.source === from && data.target === to,
      );
    while (this.trail.length > 1 && !linked(this.trail.at(-2)!, this.trail.at(-1)!))
      this.trail.pop();
    const last = this.trail.at(-1);
    return last && labels.has(last) ? last : undefined;
  }

  get busy(): boolean {
    return !this.undoing && this.trail.length > 0;
  }

  get hint(): string {
    return this.last
      ? "Click the block that is read next. Escape starts somewhere else"
      : "Click the block that is read first";
  }

  down(event: StageEvent): void {
    const { session } = this.board;
    const hit = this.under(event);
    const { last } = this;
    if (!hit || hit.id === last) return;
    if (last) {
      const links = session.state.labels;
      session.change((draft) => {
        if (!follow(draft, links, this.type.id, last, hit.id)) this.trail = [];
      });
    }
    this.trail.push(hit.id);
    session.hover(null);
  }

  /** The smallest block, because figures and tables may hold others. */
  private under({ point }: StageEvent): Shape | undefined {
    const area = (s: Shape) => {
      const { x0, y0, x1, y1 } = formOf(s).bounds;
      return (x1 - x0) * (y1 - y0);
    };
    return this.board
      .under(point)
      .filter((s) => s.look !== "ghost")
      .sort((a, b) => area(a) - area(b))[0];
  }

  move(event: StageEvent): void {
    this.board.session.hover(this.under(event)?.id ?? null);
  }
  up(): void {}

  back(): void {
    if (this.trail.length > 1) {
      this.undoing = true; // or else undo would ask this tool again
      this.board.session.undo();
      this.undoing = false;
    } else this.trail = [];
  }

  cancel(): void {
    this.trail = [];
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { pointer } = this.board;
    const from = this.last && this.board.shape(this.last);
    if (!pointer || !from) return;
    const { x0, y0 } = formOf(from).bounds;
    drawArrow(ctx, size, toScreen(view, [x0, y0]), toScreen(view, pointer), ACTIVE);
  }
}

/** Draws the number of each block at its corner, and how they follow each other. */
export function paintSteps(
  ctx: CanvasRenderingContext2D,
  view: View,
  size: StageSize,
  board: Board,
  steps: ReadonlyMap<string, number>,
  links: readonly Link[],
): void {
  if (!steps.size || board.state.peeking) return;
  const corner = (id: string) => {
    const shape = board.shape(id);
    if (!shape) return null;
    const { x0, y0 } = formOf(shape).bounds;
    return toScreen(view, [x0, y0]);
  };
  if (board.tool instanceof OrderTool) {
    for (const { data } of links) {
      const [from, to] = [corner(data.source), corner(data.target)];
      if (from && to) drawArrow(ctx, size, from, to, ACTIVE);
    }
  }
  ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
  ctx.font = '600 11px "Hanken Grotesk Variable", system-ui, sans-serif';
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  for (const shape of board.shapes) {
    const step = steps.get(shape.id);
    const at = step && corner(shape.id);
    if (!at) continue;
    const text = String(step);
    const width = Math.max(18, ctx.measureText(text).width + 10);
    ctx.beginPath();
    ctx.roundRect(at[0] - width / 2, at[1] - 9, width, 18, 9);
    ctx.fillStyle = shape.color;
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = isDark(shape.color) ? "#fff" : "#111";
    ctx.fillText(text, at[0], at[1] + 0.5);
  }
  ctx.textAlign = "left";
}
