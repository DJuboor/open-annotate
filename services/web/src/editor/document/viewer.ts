/**
 * Shows the pages of a document on the board, below each other in one long view.
 *
 * The board works on one page. Moving on makes the next page the one it works on and shifts the
 * view by the distance between them, so on screen nothing happens. The pages around it, with
 * their labels, are part of the picture.
 */
import { createStore } from "zustand/vanilla";
import { wordsField } from "@/lib/labels";
import { type Board, IMAGE, isShape, type Projection } from "../canvas/board";
import { contains, drawShapes, formOf, toPicture, type View, visiblePart } from "../canvas/draw";
import { type Bounds, overlaps, type Shape, type ShapeData } from "../canvas/geometry";
import type { StageSize } from "../canvas/stage";
import { shownAttributes } from "../required";
import type { EditorState } from "../session";
import { isBlank, placeAt, placesOf, refilled, type Table } from "../table/grid";
import { isProposal, proposed, tightened } from "../table/propose";
import type { Attribute, Label, LabelOf, ObjectClass, Payloads } from "../types";
import { extentOf, offset, pageAt, pageOf, stack } from "./layout";
import { OrderTool } from "./order";
import type { Pages } from "./pages";
import { keepTurns, readTurns, type Turns, turnPoint, turnShape } from "./turn";
import { asValue, middleOf, textOf, type Word } from "./words";

const SETTLED = 110; // after this many ms without moving, pages are drawn for the new view
const MARGIN = 24;
const READABLE = 1.8; // screen pixels per point, to compare letter by letter

const NONE: readonly Shape[] = [];

const VALUE = 60; // characters. What is longer, or on several lines, is no single value
const isSame = (a: unknown, b: string) => String(a).replace(/\s+/g, "") === b.replace(/\s+/g, "");

/** The field that holds the words in a label, when it applies to this one. */
export const textFieldOf = (
  owner: ObjectClass | undefined,
  label: Pick<Label, "attributes">,
): Attribute | undefined => wordsField(shownAttributes(owner?.attributes, label));

const NARROW = 640; // pixels. On less than that, a whole page would be too small to read
const marginOf = (width: number) => (width < NARROW ? 8 : MARGIN);

/** Shows a page the way people begin with it: all of it, or on a phone its top in full width. */
export function fitPage({ stage }: Board): void {
  const { clientWidth } = stage.host;
  const margin = marginOf(clientWidth);
  const scale = (clientWidth - 2 * margin) / stage.width;
  if (clientWidth >= NARROW) return stage.showAll();
  stage.moveTo({ scale, x: margin, y: margin });
}

interface ViewerState {
  page: number;
  drawn: number;
  turns: Turns;
}

export class Viewer {
  readonly store = createStore<ViewerState>()(() => ({ page: 0, drawn: 0, turns: {} }));
  /** Something else moves the view, so the page under it stays the current one. */
  locked = false;

  private tops: number[];
  private thumbs: number[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private readonly projections = new Map<number, Projection>();
  /** Shapes by page, until a label changes. */
  private around: Map<number, Shape[]> | null = null;
  /** Labels as they lie on pages that are turned. */
  private lying = new WeakMap<object, ShapeData>();
  private readonly classes: ReadonlyMap<string, ObjectClass>;
  private readonly stop: (() => void)[] = [];

  constructor(
    readonly board: Board,
    readonly pages: Pages,
    page = 0,
  ) {
    const { stage, session } = board;
    for (const [page, quarters] of Object.entries(readTurns(this.itemId)))
      for (let i = 0; i < quarters; i++) pages.turn(Number(page));
    this.store.setState({ turns: pages.turns });
    this.tops = stack(pages.sizes);
    this.classes = new Map(session.state.workspace.label_schema.classes?.map((c) => [c.id, c]));
    const off = new AbortController();
    const on = { capture: true, signal: off.signal };
    stage.host.addEventListener("pointermove", this.point, on);
    stage.host.addEventListener("pointerdown", this.point, on);
    this.stop.push(
      () => off.abort(),
      stage.onView(this.moved),
      session.store.subscribe(this.follow),
      board.store.subscribe(({ peeking, look }, before) => {
        if (peeking !== before.peeking || look !== before.look) this.repaint();
      }),
      pages.onChange((change, page) => {
        if (change === "size") this.resized(page);
        if (change === "picture") stage.redraw("picture");
        if (change === "words" && page === this.page) board.tell();
        this.changed();
      }),
    );
    stage.scrolls = true;
    stage.closest = 4; // a page number is read at that size, and the end of the text is in sight
    this.show(Math.max(0, Math.min(page, pages.count - 1)), { scale: 1, x: 0, y: 0 });
    fitPage(board);
  }

  destroy(): void {
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    for (const stop of this.stop) stop();
  }

  get page(): number {
    return this.store.getState().page;
  }

  private get itemId(): string {
    return this.board.session.state.workspace.item.id;
  }

  get words(): Word[] | undefined {
    return this.pages.known(this.page);
  }

  /** Lets React know, at most once per frame. */
  private changed(): void {
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      this.store.setState(({ drawn }) => ({ drawn: drawn + 1 }));
    });
  }

  private repaint(): void {
    this.around = null;
    this.board.stage.redraw("picture");
  }

  // --- Going from page to page ---------------------------------------------------------------

  /** Makes a page the current one. Without a view, everything stays where it is on screen. */
  private show(page: number, view?: View): void {
    const { stage } = this.board;
    const { sizes } = this.pages;
    const [dx, dy] = offset(sizes, this.tops, this.page, page);
    const { scale, x, y } = stage.view;
    this.store.setState({ page });
    stage.extent = extentOf(sizes, this.tops, page);
    const [width, height] = sizes[page]!;
    this.board.pointer = null;
    this.board.setProjection(this.projection(page));
    stage.setPicture(
      this.paint,
      width,
      height,
      view ?? { scale, x: x + dx * scale, y: y + dy * scale },
    );
    this.board.tell();
    for (const near of [page, page + 1, page - 1])
      if (near >= 0 && near < this.pages.count) void this.pages.wordsOf(near);
  }

  /** Goes to a page and shows its top, or all of it when it fits. */
  goTo(page: number): void {
    const { stage, session } = this.board;
    const to = Math.max(0, Math.min(page, this.pages.count - 1));
    if (to === this.page && stage.fitted) return;
    // What is selected should not change by accident once all of it is out of sight.
    const { selected, labels } = session.state;
    const isGone = (id: string) => labels.has(id) && pageOf(labels.get(id)!) !== to;
    if (selected.size && [...selected].every(isGone)) session.select([]);
    if (this.drawing) this.board.tool.cancel();
    const whole = stage.fitted;
    const [width, height] = this.pages.sizes[to]!;
    const { clientWidth, clientHeight } = stage.host;
    const { scale, x } = stage.view;
    const [dx] = offset(this.pages.sizes, this.tops, this.page, to);
    const spare = clientHeight - height * scale;
    this.show(to, {
      scale,
      x: width * scale < clientWidth ? (clientWidth - width * scale) / 2 : x + dx * scale,
      y: spare > 0 ? spare / 2 : MARGIN,
    });
    if (whole) fitPage(this.board);
  }

  fitWidth(): void {
    const { stage } = this.board;
    const [width] = this.pages.sizes[this.page]!;
    const { clientWidth, clientHeight } = stage.host;
    const margin = marginOf(clientWidth);
    const scale = (clientWidth - 2 * margin) / width;
    // What was in the middle stays there, but there is nothing to see above the page.
    const middle = clientHeight / 2;
    const y = middle - ((middle - stage.view.y) / stage.view.scale) * scale;
    this.show(this.page, { scale, x: margin, y: Math.min(margin, y) });
  }

  /** Turns the page clockwise by a quarter. It is stored as if nobody had. */
  turn(): void {
    const { page, pages } = this;
    const { stage } = this.board;
    if (this.drawing) this.board.tool.cancel();
    const [width, height] = pages.sizes[page]!;
    const { scale } = stage.view;
    const [x, y] = [stage.host.clientWidth / 2, stage.host.clientHeight / 2];
    const middle = turnPoint(toPicture(stage.view, [x, y]), height);
    pages.turn(page);
    keepTurns(this.itemId, pages.turns);
    // Close up, what is in the middle stays there. Otherwise all of the page is in sight again.
    if (width * scale <= stage.host.clientWidth) fitPage(this.board);
    else stage.moveTo({ scale, x: x - middle[0] * scale, y: y - middle[1] * scale });
  }

  /** Goes to a place on a page, moving as little as possible. */
  reveal(page: number, part: Bounds): void {
    if (page !== this.page) this.goTo(page);
    this.board.stage.reveal(part);
  }

  /** Selects a label and goes to it. */
  open(label: Label): void {
    this.board.session.select([label.id]);
    this.reach(label);
  }

  /** Shows a label large enough to judge it. Its page stays the current one until this is unlocked. */
  study(label: Label, covered: number): void {
    this.locked = false;
    const page = pageOf(label);
    if (page !== this.page && page < this.pages.count) this.goTo(page);
    this.locked = true;
    const { stage } = this.board;
    if (stage.view.scale < READABLE) stage.zoomInto(this.boundsOf(label)!, READABLE);
    this.board.study(label.id, covered);
  }

  /** Goes to a label. */
  reach(label: Label): void {
    this.turnTo(label);
    this.board.reveal([label.id]);
  }

  /** Goes to the page of a label. */
  turnTo(label: Label): void {
    const page = pageOf(label);
    if (page !== this.page && page < this.pages.count) this.goTo(page);
  }

  private get busy(): boolean {
    return this.locked || this.drawing || this.board.select.busy;
  }

  /** In the middle of a shape, which belongs to one page. The reading order does not. */
  private get drawing(): boolean {
    const { tool } = this.board;
    return tool.busy && !(tool instanceof OrderTool);
  }

  /** The page under the pointer is the one people mean. */
  private readonly point = (event: PointerEvent): void => {
    if (this.busy || (event.type === "pointermove" && event.buttons)) return;
    const { stage } = this.board;
    const box = stage.host.getBoundingClientRect();
    const [x, y] = toPicture(stage.view, [event.clientX - box.left, event.clientY - box.top]);
    const page = pageAt(this.tops, this.tops[this.page]! + y);
    if (page === this.page) return;
    const [dx, dy] = offset(this.pages.sizes, this.tops, this.page, page);
    const [width, height] = this.pages.sizes[page]!;
    const on = x >= dx && x <= dx + width && y >= dy && y <= dy + height;
    if (on) this.show(page);
  };

  private readonly moved = (view: View): void => {
    clearTimeout(this.timer);
    this.timer = setTimeout(this.wish, SETTLED);
    if (this.busy) return;
    const height = this.board.stage.host.clientHeight;
    const [from, to] = [view.y, view.y + this.pages.sizes[this.page]![1] * view.scale];
    // The current page stays that until most of what is in sight belongs to another one.
    if (from < height * 0.7 && to > height * 0.3) return;
    const middle = pageAt(this.tops, this.tops[this.page]! + (height / 2 - view.y) / view.scale);
    if (middle !== this.page) this.show(middle);
  };

  private resized(page: number): void {
    this.tops = stack(this.pages.sizes);
    this.lying = new WeakMap();
    this.store.setState({ turns: this.pages.turns });
    if (page === this.page) {
      const { stage } = this.board;
      const whole = stage.fitted;
      this.show(page, stage.view);
      if (whole) stage.showAll();
    } else this.board.stage.extent = extentOf(this.pages.sizes, this.tops, this.page);
    this.repaint();
    clearTimeout(this.timer);
    this.timer = setTimeout(this.wish, SETTLED);
  }

  /** Goes to the page of a label that was selected somewhere else: in a list, or by Tab. */
  private readonly follow = (state: EditorState, before: EditorState): void => {
    const { labels, hidden, ghosts, selected } = state;
    if (labels !== before.labels || hidden !== before.hidden || ghosts !== before.ghosts) {
      this.repaint();
      this.changed();
    }
    const [id, more] = selected;
    if (selected === before.selected || !id || more || this.locked || this.board.pointer) return;
    const label = labels.get(id);
    const page = label && pageOf(label);
    if (page === undefined || page >= this.pages.count) return;
    if (page !== this.page) this.goTo(page);
    this.board.reveal([id]);
  };

  // --- Drawing -------------------------------------------------------------------------------

  /** Pages of which the list shows small pictures. */
  list(thumbs: number[]): void {
    this.thumbs = thumbs;
    this.wish();
  }

  private readonly wish = (): void => {
    const { stage } = this.board;
    const size = { width: stage.host.clientWidth, height: stage.host.clientHeight };
    const seen = this.inSight(stage.view, size);
    const first = seen[0]?.page ?? this.page;
    const last = seen.at(-1)?.page ?? this.page;
    seen.sort((a, b) => Math.abs(a.page - this.page) - Math.abs(b.page - this.page));
    this.pages.want({
      scale: stage.view.scale * (window.devicePixelRatio || 1),
      seen: seen.map(({ page, view }) => {
        const [width, height] = this.pages.sizes[page]!;
        const part = visiblePart(view, size.width, size.height);
        return {
          page,
          part: {
            x0: Math.max(0, part.x0),
            y0: Math.max(0, part.y0),
            x1: Math.min(width, part.x1),
            y1: Math.min(height, part.y1),
          },
        };
      }),
      near: [last + 1, first - 1, last + 2].filter((p) => p >= 0 && p < this.pages.count),
      thumbs: this.thumbs,
    });
  };

  /** The pages that can be seen, each with the view that it has. */
  inSight(view: View, size: { width: number; height: number }) {
    const seen = visiblePart(view, size.width, size.height);
    const top = this.tops[this.page]!;
    const found: { page: number; view: View }[] = [];
    const last = pageAt(this.tops, top + seen.y1);
    for (let page = pageAt(this.tops, top + seen.y0); page <= last; page++) {
      const [dx, dy] = offset(this.pages.sizes, this.tops, this.page, page);
      const [width, height] = this.pages.sizes[page]!;
      if (!overlaps({ x0: dx, y0: dy, x1: dx + width, y1: dy + height }, seen)) continue;
      const { scale } = view;
      found.push({ page, view: { scale, x: view.x + dx * scale, y: view.y + dy * scale } });
    }
    return found;
  }

  private readonly paint = (ctx: CanvasRenderingContext2D, view: View, size: StageSize): void => {
    const { ratio } = size;
    for (const { page, view: at } of this.inSight(view, size)) {
      const [width, height] = this.pages.sizes[page]!;
      const zoom = ratio * at.scale;
      ctx.setTransform(zoom, 0, 0, zoom, ratio * at.x, ratio * at.y);
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      for (const { canvas, part } of this.pages.pictures(page))
        ctx.drawImage(canvas, part.x0, part.y0, part.x1 - part.x0, part.y1 - part.y0);
      const wrong = this.pages.broken.get(page);
      if (wrong) {
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.font = '500 13px "Hanken Grotesk Variable", system-ui, sans-serif';
        ctx.textAlign = "center";
        ctx.fillStyle = "#525256";
        const middle = [at.x + (width * at.scale) / 2, at.y + (height * at.scale) / 2] as const;
        ctx.fillText(wrong, ...middle, width * at.scale - 16);
        ctx.textAlign = "left";
      }
      if (page === this.page) continue;
      const { look } = this.board.state;
      if (!drawShapes(ctx, this.shapesOn(page), at, size, look)) this.board.stage.redraw("picture");
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  };

  /** The labels on a page. All pages are read at once, because the list shows many of them. */
  shapesOn(page: number): readonly Shape[] {
    if (!this.around) {
      this.around = new Map();
      for (const shape of this.board.shapesIn(this.anywhere)) {
        const on = shape.data.page ?? 0;
        const others = this.around.get(on);
        if (others) others.push(shape);
        else this.around.set(on, [shape]);
      }
    }
    return this.around.get(page) ?? NONE;
  }

  // --- Labels --------------------------------------------------------------------------------

  /** The shape of a label as it lies on its page now. */
  private readonly read = (label: Label): ShapeData | null => {
    const data = IMAGE.read(label);
    const page = pageOf(label);
    const quarters = this.pages.turns[page];
    if (!data || !quarters) return data;
    let known = this.lying.get(data);
    if (!known) {
      const [width, height] = this.pages.sizes[page]!;
      known = turnShape(data, quarters % 2 ? [height, width] : [width, height], quarters);
      this.lying.set(data, known);
    }
    return known;
  };
  private readonly anywhere: Projection = { ...IMAGE, read: this.read };

  /** Where a label is on its page, as the page lies now. */
  readonly boundsOf = (label: Label): Bounds | null => {
    const data = this.read(label);
    return data && formOf({ kind: label.kind, data } as Shape).bounds;
  };

  private projection(page: number): Projection {
    let known = this.projections.get(page);
    if (!known) {
      const here = (data: ShapeData) => {
        const back = (4 - (this.pages.turns[page] ?? 0)) % 4;
        return { ...turnShape(data, this.pages.sizes[page]!, back), page } as Label["data"];
      };
      known = {
        read: (label) => (pageOf(label) === page ? this.read(label) : null),
        write: (label, data) =>
          here(
            label.kind === "table" && "cells" in data
              ? this.followed(this.read(label) as Table, data, page)
              : data,
          ),
        fresh: here,
        attributes: (label, data) => this.withText(label, data, page),
      };
      this.projections.set(page, known);
    }
    return known;
  }

  // --- Tables ------------------------------------------------------------------------------------

  /** The table that the page suggests for a box somebody drew around one. */
  readonly tableIn = (box: Payloads["bbox"]): Table => {
    const { page, words = [] } = this;
    return this.suggested(tightened(box, words, this.pages.ruled(page)), page);
  };

  private suggested(box: Payloads["bbox"], page: number): Table {
    const table = proposed(box, this.pages.known(page) ?? [], this.pages.ruled(page));
    return refilled(table, table, this.saidOn(page));
  }

  /** A table in its box again, with the rows, columns and texts that the page suggests. */
  filled(label: LabelOf<"table">): LabelOf<"table"> {
    const { x, y, w, h, r } = this.read(label) as Table;
    const page = pageOf(label);
    const data = this.projection(page).fresh(this.suggested({ x, y, w, h, r: r ?? 0 }, page));
    return { ...label, data: data as Table };
  }

  /**
   * A table after a change: its texts follow the page, as long as nobody typed them. In another box
   * it is proposed again, as long as nobody changed its lines or cells.
   */
  private followed(before: Table, after: Table, page: number): Table {
    const said = this.saidOn(page);
    const [words, ruled] = [this.pages.known(page) ?? [], this.pages.ruled(page)];
    const isResized = before.w !== after.w || before.h !== after.h;
    const isUntouched = () => isBlank(before) || isProposal(before, words, ruled, said);
    if (isResized && words.length && isUntouched()) {
      const { x, y, w, h, r } = after;
      return this.suggested({ x, y, w, h, r: r ?? 0 }, page);
    }
    return refilled(before, after, said);
  }

  /** Says what a page has in each cell of a table: the words whose middle is in it, in one line. */
  private readonly saidOn =
    (page: number) =>
    (table: Table): string[] => {
      const places = placesOf(table);
      const inside = new Map(table.cells.map((cell) => [cell, [] as Word[]]));
      for (const word of this.pages.known(page) ?? []) {
        const at = placeAt(table, middleOf(word.box));
        const cell = at && places[at.row]?.[at.column];
        if (cell) inside.get(cell)!.push(word);
      }
      return table.cells.map((cell) => textOf(inside.get(cell)!).replaceAll("\n", " "));
    };

  /**
   * The text inside a shape belongs to the label when its class has a field for it. It follows
   * the shape until somebody corrects it.
   */
  private withText(
    label: Pick<Label, "class_id" | "kind" | "attributes"> & Partial<Pick<Label, "data">>,
    data: ShapeData,
    page: number,
  ): Label["attributes"] {
    const field = textFieldOf(this.classes.get(label.class_id), label);
    if (!field) return label.attributes;
    const { [field.id]: said, ...rest } = label.attributes;
    if (said && (!label.data || !isSame(said, this.textIn(label as Label))))
      return label.attributes;
    const text = this.textAt(label.kind, data, page);
    return text ? { ...rest, [field.id]: text } : rest;
  }

  /**
   * Labels whose field for the words is empty, and tables with a single empty cell, although the
   * page has words there. Pages that nobody read yet are read for it, and `drawn` says when.
   */
  withoutText(): { label: Label; filled: () => Label }[] {
    return [...this.board.session.state.labels.values()].flatMap((label) => {
      if (!isShape(label.kind)) return [];
      const field = textFieldOf(this.classes.get(label.class_id), label)?.id;
      const isTable = label.kind === "table" && isBlank(label.data);
      if (!isTable && (!field || label.attributes[field])) return [];
      const page = pageOf(label);
      if (page < this.pages.count) void this.pages.wordsOf(page);
      const text = this.textIn(label);
      if (!text) return [];
      const filled = (): Label =>
        isTable
          ? this.filled(label)
          : { ...label, attributes: { ...label.attributes, [field!]: text } };
      return [{ label, filled }];
    });
  }

  /** What the page says inside a label: the words whose middle is in it. */
  textIn(label: Label): string {
    const data = this.read(label);
    return data ? this.textAt(label.kind, data, pageOf(label)) : "";
  }

  private textAt(kind: Label["kind"], data: ShapeData, page: number): string {
    const shape = { kind, data } as Shape;
    const words = (this.pages.known(page) ?? []).filter((w) => contains(shape, middleOf(w.box)));
    const text = textOf(words);
    return text.length > VALUE || text.includes("\n") ? text : asValue(text);
  }
}
