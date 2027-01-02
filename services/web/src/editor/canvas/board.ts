/**
 * Joins the labels of a session with the stage: decides which shapes are drawn, and gives the
 * tools what they need to make and change labels. The image, video and document editors all
 * work through it. They differ only in their Projection, which says how a label looks in the
 * picture that is shown now.
 */
import { createStore } from "zustand/vanilla";
import { classLists, isCrowd } from "@/lib/labels";
import { linkHint } from "../Hint";
import { takeBack } from "../panels/remarks";
import { thingsIn } from "../same";
import type { EditorSession, EditorState } from "../session";
import { tableFrom } from "../table/grid";
import {
  isSuggestion,
  isTrack,
  type Kind,
  type Label,
  newId,
  type ObjectClass,
  type Payloads,
  type ShapeKind,
} from "../types";
import {
  contains,
  drawArrow,
  drawMarked,
  drawName,
  drawShapes,
  drawVersionNames,
  formOf,
  INK,
  inPicture,
  type Look,
  pick,
  toPicture,
  toScreen,
  type View,
  visiblePart,
} from "./draw";
import { Gaps } from "./gaps";
import {
  around,
  type Bounds,
  boxFrom,
  clamp,
  grown,
  handleAt,
  keepInside,
  moved,
  nearestOnOutline,
  overlaps,
  type Point,
  resized,
  rotate,
  round,
  type Shape,
  type ShapeData,
  shareWithin,
  union,
} from "./geometry";
import { moveMask } from "./mask";
import { type Controls, DOT, Stage, type StageEvent, type StageSize } from "./stage";
import { BoxTool } from "./tools/box";
import { BrushTool } from "./tools/brush";
import { KeypointTool } from "./tools/keypoints";
import { OutlineTool } from "./tools/outline";
import { SelectTool, label as tag } from "./tools/select";

const STRIDE = 40; // how far one press of an arrow key moves the picture, in screen pixels

/** How labels look in the picture that is shown now: this image, frame or page. */
export interface Projection {
  /** The shape of a label here, or null when it is not in this picture. */
  read(label: Label): ShapeData | null;
  /** The new data of a label whose shape changed here. */
  write(label: Label, data: ShapeData): Label["data"];
  /** The data of a new label with this shape. */
  fresh(data: ShapeData): Label["data"];
  /** Attributes that follow from where a new or changed shape is, such as the text inside it. */
  attributes?(
    label: Pick<Label, "class_id" | "kind" | "attributes"> & Partial<Pick<Label, "data">>,
    data: ShapeData,
  ): Label["attributes"];
  /** Changes a new label before it is added, where shapes alone do not say everything. */
  adopt?(label: NewLabel): NewLabel;
  /** The shape was worked out from others, nobody drew it here. Its handles are hollow. */
  between?(label: Label): boolean;
  /** Whether a new shape belongs to a label that is not in this picture yet. */
  goesOn?(label: Label): boolean;
  /** What is left of a label that was erased in this picture. Without this, nothing is. */
  gone?(label: Label): Label["data"] | null;
  /** What stands beside the name of a shape, such as how long it is. */
  note?(kind: ShapeKind, data: ShapeData, classId: string): string;
}
type NewLabel = Parameters<EditorSession["add"]>[0];

/** What an editor needs to be different about the keys of the canvas. */
export interface BoardOptions {
  /** Other keys for tools, where the usual ones are taken. */
  keys?: Partial<Record<ToolName, string>>;
  /** Space and the arrow keys play. Labels move with Alt and an arrow key. */
  playKeys?: boolean;
  /** What is selected can be dragged with every tool, because moving it is the usual next step. */
  dragsSelected?: boolean;
  /** The line of a box is drawn around it, so it covers nothing of what it fits exactly. */
  linesOutside?: boolean;
  /** The picture is a slice of many. A finger that has nothing to draw goes through them. */
  hasSlices?: boolean;
  /**
   * Pulling draws one straight line, to measure something, and an outline closes when the button
   * goes up. Clicks still make lines with corners, and outlines point by point.
   */
  straight?: boolean;
}

export const IMAGE: Projection = {
  read: (label) => (isShape(label.kind) && !isTrack(label.data) ? (label.data as ShapeData) : null),
  write: (_, data) => data,
  fresh: (data) => data,
};

export const isShape = (kind: Kind): kind is ShapeKind =>
  ["bbox", "polygon", "polyline", "keypoints", "mask", "table"].includes(kind);

/** What each key would do now, in the words of a button. */
export interface Buttons {
  /** Enter. */
  finish?: string;
  /** Tab. */
  skip?: string;
  /** Holding Alt. */
  alt?: string;
}

/** Something people draw or change shapes with. */
export interface Tool {
  readonly cursor: string;
  /** What to do next, in a few words. */
  readonly hint: string;
  /** In the middle of something that is not a label yet. */
  readonly busy: boolean;
  /** The kinds of labels it makes. Empty for tools that make none. */
  readonly makes: readonly ShapeKind[];
  /** Chosen only for a moment, so nobody goes on with it in the next task. */
  readonly passing?: boolean;
  down(event: StageEvent): void;
  move(event: StageEvent, held: boolean): void;
  up(event: StageEvent): void;
  double?(event: StageEvent): void;
  /** Enter: what was drawn is complete. */
  finish?(): void;
  /** Escape, or another tool was chosen: forget what was drawn. */
  cancel(): void;
  /** Backspace or undo while drawing: take the last step back. */
  back?(): void;
  /** Tab while drawing. */
  skip?(): void;
  /**
   * Something else comes next: keep what is good enough to be a label, or else forget it. Says
   * what went wrong when something that somebody asked to keep did not come.
   */
  settle?(): Promise<string | null>;
  /** A class was chosen while something waits to be kept, which gets it. False when nothing does. */
  give?(owner: ObjectClass): boolean;
  /** The label that the next stroke belongs to, if it is not a new one. */
  readonly goesOn?: string | null;
  /** What the next click places, for tools that place one thing after another. */
  readonly places?: string;
  /** The right button does something while drawing, so it opens no menu. */
  readonly usesRight?: boolean;
  /** What a finger is placing exactly right now. */
  readonly aim?: Point | null;
  /** The finger was the beginning of a zoom: forget what it started. */
  release?(): void;
  /** The keys that make sense now, as buttons for people who have no keys. */
  readonly buttons?: Buttons;
  /** Draws what is not a label yet. */
  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void;
}

/** Changes what is in the one label that is selected, such as the lines and cells of a table. */
export interface Parts extends Tool {
  /** What can be done with the label, or null when it has no parts. */
  readonly advice: string | null;
  /** Whether a press here is for it, whichever tool is in hand. */
  takes(event: StageEvent): boolean;
  /** Whether a finger that moves from here changes something, and does not move the picture. */
  drags(event: StageEvent): boolean;
}

export type ToolName =
  | "select"
  | "pan"
  | "box"
  | "polygon"
  | "line"
  | "keypoints"
  | "brush"
  | (string & {});

export interface BoardState {
  tool: ToolName;
  hint: string;
  scale: number;
  look: Look;
  /** What is labeled is dark, to find what is not. The share that is left, or null when it is off. */
  gaps: number | null;
  /** Labels are out of the way for a moment. */
  peeking: boolean;
  snap: boolean;
  brush: { size: number; erase: boolean; protect: boolean };
  /** Somebody points with a finger. */
  touch: boolean;
  /** Something is being drawn that is not a label yet. */
  busy: boolean;
  buttons: Buttons;
  /** The button for Alt is down, for those who draw with a finger. */
  alt: boolean;
  /** How many labels can be pasted. */
  copied: number;
  /** How many tools there are. Those that need a model come later. */
  tools: number;
  /** Finds everything that looks like what is selected, where a model can do that. */
  findRest: (() => void) | null;
  /** Where somebody asked for a menu, or tapped last: several labels may lie there. */
  asked: Point | null;
}

const FINGER = 22; // pixels around a handle that a fingertip can hit
const NO_BUTTONS: Buttons = {};
const KEPT = "oa-canvas";
type Kept = Pick<BoardState, "look" | "snap" | "brush">;
const DEFAULTS: Kept = {
  look: { fill: 0.12, names: false },
  snap: false,
  brush: { size: 24, erase: false, protect: true },
};

/** The tool and the class somebody worked with last, to go on with them in the next task. */
let used: { project: string; tool: ToolName; classId: string | null } | null = null;

/** What was copied. It outlives the task, so labels can be pasted into the next one. */
let clipboard: Pick<Label, "class_id" | "kind" | "data" | "attributes">[] = [];

export class Board implements Controls {
  readonly stage: Stage;
  readonly store;
  shapes: readonly Shape[] = [];
  readonly tools = new Map<ToolName, Tool>();
  readonly select: SelectTool;
  /** For labels that have parts. */
  parts: Parts | null = null;
  /** Whether anything can be drawn. Where people only answer questions, a drag moves the picture. */
  readonly draws: boolean;
  /** Where the pointer is, in pixels of the picture; null when it is somewhere else. */
  pointer: Point | null = null;
  /** Labels that a tool draws itself for now. */
  readonly taken = new Set<string>();
  /** Relations that are not drawn as arrows, because the editor shows them in its own way. */
  readonly unlinked = new Set<string>();
  /** Pixels that may be painted, column by column as in a Bitmap. Null when all of them may. */
  allowed: (() => Uint8Array | null) | null = null;
  /** Told when somebody chooses a tool, also the one that is in hand already. */
  onTool: ((tool?: Tool) => void) | null = null;
  /** What an editor draws between the labels and what is selected. */
  extra: ((ctx: CanvasRenderingContext2D, view: View, size: StageSize) => void) | null = null;

  private readonly made = new WeakMap<Label, Shape>();
  private readonly classes: ReadonlyMap<string, ObjectClass>;
  private readonly lists: ReturnType<typeof classLists>;
  private readonly gaps = new Gaps();
  /** The tool that somebody drew with last. */
  private inHand: ToolName = "select";
  private byId = new Map<string, Shape>();
  private edits: ReadonlyMap<string, ShapeData | null> = new Map();
  private shift: { ids: ReadonlySet<string>; dx: number; dy: number } | null = null;
  /** The tool that got the button going down, until it goes up again. */
  private holding: Tool | null = null;
  /** The tool that the pointer is over something for, while another one is in hand. */
  private near: Tool | null = null;
  private readonly stop: (() => void)[] = [];

  constructor(
    readonly session: EditorSession,
    host: HTMLElement,
    private projection: Projection = IMAGE,
    readonly options: BoardOptions = {},
  ) {
    this.stage = new Stage(host);
    this.stage.spacePans = !options.playKeys;
    this.stage.controls = this;
    this.classes = new Map(session.state.workspace.label_schema.classes?.map((c) => [c.id, c]));
    this.lists = classLists(session.state.workspace.label_schema);
    for (const r of session.state.workspace.label_schema.relations ?? [])
      if (r.means === "same") this.unlinked.add(r.id);
    // Where shapes may leave the picture, there is some room around it to draw in.
    if ([...this.classes.values()].some((c) => c.beyond_edges))
      this.stage.around = () =>
        this.shapes.reduce((all, s) => union(all, formOf(s).bounds), grown(this.picture, 0.12));
    this.store = createStore<BoardState>()(() => ({
      ...DEFAULTS,
      ...(JSON.parse(localStorage.getItem(KEPT) ?? "{}") as Partial<Kept>),
      tool: "select",
      hint: "",
      scale: this.stage.view.scale,
      gaps: null,
      peeking: false,
      touch: this.stage.touch,
      busy: false,
      buttons: NO_BUTTONS,
      alt: false,
      copied: clipboard.length,
      tools: 0,
      findRest: null,
      asked: null,
    }));
    this.stage.onTouch = (touch) => {
      this.store.setState({ touch, alt: false });
      this.tell();
    };
    this.stage.look = this.state.look;
    this.select = new SelectTool(this);
    this.tools.set("select", this.select);
    this.tools.set("box", new BoxTool(this));
    this.tools.set("table", new BoxTool(this, (box) => tableFrom(box)));
    this.tools.set("polygon", new OutlineTool(this, "polygon"));
    this.tools.set("line", new OutlineTool(this, "polyline"));
    this.tools.set("keypoints", new KeypointTool(this));
    this.tools.set("brush", new BrushTool(this));
    this.draws = [...this.tools.values()].some((t) => t.makes.length && this.canUse(t));
    this.stop.push(
      session.store.subscribe(this.follow),
      this.stage.onView(({ scale }) => this.store.setState({ scale })),
    );
    session.onPickClass = (id, isGiven) => {
      if (!isGiven && this.tool.give?.(this.classes.get(id)!)) return;
      void this.tool.settle?.();
      // The next label may well begin on the last one, which would be changed if it stayed selected.
      if (session.state.drawing && !isGiven) session.select([]);
      if (!session.state.drawing && isGiven) this.pickTool(this.inHand);
      else this.toolFor(id);
    };
    session.beforeUndo = () => this.back();
    session.beforeSubmit = async () => {
      // Also a tool that was put down may still be waiting for a model.
      for (const tool of this.tools.values()) {
        const error = await tool.settle?.();
        if (error) return [{ annotation_id: null, field: "", message: `Not submitted. ${error}` }];
      }
      return undefined;
    };
    session.picture = async () => {
      session.select([]); // its handles are for working and not for showing
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return this.stage.seen();
    };
    this.refresh();
    if (!session.state.readOnly && session.stage === "annotate") this.goOn();
    this.tell();
  }

  /** Starts with the tool and the class of the last task, or with those for the first class. */
  private goOn(): void {
    const { session } = this;
    const { project, label_schema } = session.state.workspace;
    const before = used?.project === project.id ? used : null;
    if (label_schema.classes?.some((c) => c.id === before?.classId))
      session.store.setState({ activeClass: before!.classId });
    // With a finger the first thing is to go through the slices, and a tool would draw on them.
    if (this.options.hasSlices && this.state.touch) return;
    if (before && (this.tools.has(before.tool) || before.tool === "pan"))
      return this.pickTool(before.tool);
    if (session.state.activeClass) this.toolFor(session.state.activeClass);
    used = before ?? used; // the tool may still come, see addTool
  }

  /** Adds a tool that only some editors have. It is chosen right away if it was used last. */
  addTool(name: ToolName, tool: Tool): void {
    const { readOnly, workspace } = this.session.state;
    this.tools.set(name, tool);
    this.store.setState({ tools: this.tools.size });
    const wasUsed = used?.project === workspace.project.id && used.tool === name;
    if (wasUsed && !readOnly && this.session.stage === "annotate") this.pickTool(name);
  }

  destroy(): void {
    this.tool.cancel();
    for (const stop of this.stop) stop();
    this.session.onPickClass = null;
    this.session.beforeUndo = null;
    this.session.beforeSubmit = null;
    this.session.picture = null;
    this.stage.destroy();
  }

  get state(): BoardState {
    return this.store.getState();
  }

  /** Changes a setting. The look, snapping and the brush are remembered in this browser. */
  set(part: Partial<BoardState>): void {
    this.store.setState(part);
    const { look, snap, brush } = this.state;
    localStorage.setItem(KEPT, JSON.stringify({ look, snap, brush }));
    if (part.look || part.peeking !== undefined) this.refresh();
    this.stage.redraw("overlay");
    this.stage.refreshCursor();
  }

  // --- Which shapes are drawn ----------------------------------------------------------------

  /** Another image, frame or page: read every label again. */
  setProjection(projection: Projection): void {
    this.projection = projection;
    this.refresh();
  }

  private readonly follow = (state: EditorState, before: EditorState): void => {
    if (
      state.labels !== before.labels ||
      state.hidden !== before.hidden ||
      state.ghosts !== before.ghosts
    ) {
      this.refresh();
    } else if (state.selected !== before.selected || state.hovered !== before.hovered) {
      this.stage.redraw("overlay");
    }
    if (state.activeClass !== before.activeClass) {
      this.remember();
      this.stage.redraw("overlay");
    }
    if (
      state.selected !== before.selected ||
      state.linkMode !== before.linkMode ||
      state.linking !== before.linking
    )
      this.tell();
  };

  /** Builds the list of shapes. Shapes of labels that did not change are kept. */
  refresh(): void {
    this.shapes = this.shapesIn(this.projection);
    this.byId = new Map(this.shapes.filter((s) => s.look !== "ghost").map((s) => [s.id, s]));
    this.stage.look = this.state.look;
    if (this.state.gaps !== null) this.findGaps();
    this.draw();
  }

  /** Darkens what is labeled, or stops doing so. */
  showGaps(on: boolean): void {
    if (on) this.findGaps();
    else this.store.setState({ gaps: null });
    this.stage.redraw("overlay");
  }

  private findGaps(): void {
    this.gaps.update(this.shapes, this.stage.width, this.stage.height);
    this.store.setState({ gaps: this.gaps.share });
  }

  /** The shapes in a picture, which need not be the one that is shown now. */
  shapesIn(projection: Projection): Shape[] {
    const { labels, hidden, comparing, ghosts } = this.session.state;
    const shapes: Shape[] = [];
    const add = (label: Label, look: Shape["look"]) => {
      if (hidden.has(label.id) || hidden.has(label.class_id)) return;
      const shape = this.shapeOf(projection, label, look);
      if (shape) shapes.push(shape);
    };
    if (!this.state.peeking) {
      for (const label of labels.values()) add(label, isSuggestion(label) ? "dashed" : undefined);
      // Those of a review lie on top of everything, see paintGhosts.
      if (comparing) for (const label of ghosts) add(label, "ghost");
    }
    return shapes;
  }

  private shapeOf(projection: Projection, label: Label, look: Shape["look"]): Shape | null {
    const data = projection.read(label);
    if (!data) return null;
    const known = this.made.get(label);
    const between = projection.between?.(label) ?? false;
    if (known?.data === data && known.look === look && !known.between === !between) return known;
    const owner = this.classes.get(label.class_id);
    const shape = {
      id: label.id,
      kind: label.kind,
      data,
      color: owner?.color ?? "#808080",
      name: [
        owner?.name ?? this.session.nameOf(label.class_id),
        this.noteOf(label.kind, data, label.class_id),
      ]
        .filter(Boolean)
        .join(" "),
      look,
      between,
      skeleton: owner?.skeleton,
      crowd: isCrowd(label.attributes),
      outside: this.options.linesOutside,
    } as Shape;
    this.made.set(label, shape);
    return shape;
  }

  /** What stands beside the name of a shape, also of one that is not a label yet. */
  noteOf(kind: Label["kind"], data: ShapeData, classId = ""): string {
    return (isShape(kind) && this.projection.note?.(kind, data, classId)) || "";
  }

  /** What is being changed right now is drawn on top, so the others stay as they are. */
  private draw(): void {
    const away = (s: Shape) =>
      this.edits.has(s.id) || this.shift?.ids.has(s.id) || this.taken.has(s.id);
    const busy = this.edits.size || this.shift || this.taken.size;
    this.stage.setShapes(
      busy ? this.shapes.filter((s) => s.look === "ghost" || !away(s)) : this.shapes,
    );
  }

  /** Leaves labels to a tool that draws them itself. */
  take(ids: Iterable<string>): void {
    this.taken.clear();
    for (const id of ids) this.taken.add(id);
    this.draw();
  }

  /** The shape of a label as it looks now, also while it is being changed. */
  shape(id: string): Shape | undefined {
    const shape = this.byId.get(id);
    const data = this.edits.get(id);
    return shape && data ? ({ ...shape, data, between: false } as Shape) : shape;
  }

  get selected(): Shape[] {
    return [...this.session.state.selected].flatMap((id) => this.shape(id) ?? []);
  }

  /**
   * Whether a selected label is only that because it was drawn or corrected last, with the tool for
   * the next one in hand. It has no handles then, and a press beside it draws, however close it is.
   * Fingers and labels that move from frame to frame keep their handles, and a mask or a table is
   * worked on right away.
   */
  isDone(id: string): boolean {
    const kind = this.session.state.labels.get(id)?.kind;
    const isMask = kind === "mask" || kind === "table";
    const { dragsSelected } = this.options;
    return this.session.isDone(id) && !isMask && !dragsSelected && !this.state.touch;
  }

  /** @param reach How far beside a shape still counts, in pixels of the screen. */
  under(point: Point, reach = this.state.touch ? 14 : 6): Shape[] {
    return pick(this.shapes, point, this.px(reach));
  }

  // --- Making and changing labels ------------------------------------------------------------

  /** Pixels of the screen as pixels of the picture. */
  px(screen: number): number {
    return screen / this.stage.view.scale;
  }

  /** How close to a point counts as on it, in pixels of the picture. A finger is less exact. */
  reach(screen: number): number {
    return this.px(this.state.touch ? FINGER : screen);
  }

  /** The class of new labels of this kind, if the class allows it. */
  classFor(...kinds: ShapeKind[]): ObjectClass | null {
    const active = this.classes.get(this.session.state.activeClass ?? "");
    return active && kinds.some((k) => active.kinds.includes(k)) ? active : null;
  }

  /** The selected label that a new shape of this kind goes on with, as in the slices of a scan. */
  goingOn(kind: ShapeKind, owner = this.classFor(kind)): Label | null {
    const { selected, labels } = this.session.state;
    const [id, more] = selected;
    const label = id && !more ? labels.get(id) : undefined;
    const fits = label?.kind === kind && label.class_id === owner?.id && !this.byId.has(label.id);
    return fits && this.projection.goesOn?.(label) ? label : null;
  }

  /** Makes a label of the active class, or of another one, and selects it. */
  create(kind: ShapeKind, data: ShapeData, owner = this.classFor(kind)): string | null {
    if (!owner || this.session.state.readOnly) return null;
    const same = this.goingOn(kind, owner);
    if (same) {
      this.apply(new Map([[same.id, data]]));
      return same.id;
    }
    const attributes = startOf(owner);
    const made = { class_id: owner.id, kind, attributes };
    const follow = this.projection.attributes?.(made, data);
    const together = `create:${Date.now()}`;
    const id = this.add({ ...made, attributes: follow ?? attributes }, data, together);
    if (this.lists.absent) takeBack(this.session, this.lists.absent, owner.id, together);
    this.session.select([id]);
    return id;
  }

  /** Makes labels that a model found, in one step to undo. Checked are those a person looked at. */
  suggest(
    found: readonly { kind: ShapeKind; data: ShapeData; score: number | null }[],
    owner: ObjectClass,
    isChecked: boolean,
  ): string[] {
    if (!found.length || this.session.state.readOnly) return [];
    const ids = found.map(newId);
    const attributes = startOf(owner);
    const together = `suggest:${Date.now()}`;
    this.session.change((draft) => {
      for (const [i, { kind, data, score }] of found.entries()) {
        const made = { class_id: owner.id, kind, attributes };
        const label = {
          ...made,
          attributes: this.projection.attributes?.(made, data) ?? attributes,
          data: this.projection.fresh(data),
        } as NewLabel;
        const about = { source: "model", confidence: score, edited: isChecked, id: ids[i]! };
        draft.put({ ...(this.projection.adopt?.(label) ?? label), ...about } as Label);
      }
    }, together);
    if (this.lists.absent) takeBack(this.session, this.lists.absent, owner.id, together);
    return ids;
  }

  private add(label: Omit<NewLabel, "data">, shape: ShapeData, merge?: string): string {
    const made = { ...label, data: this.projection.fresh(shape) } as NewLabel;
    return this.session.add(this.projection.adopt?.(made) ?? made, merge);
  }

  /** Shows changed shapes without changing the labels yet. */
  preview(edits: ReadonlyMap<string, ShapeData | null>): void {
    const same =
      edits.size === this.edits.size && [...edits.keys()].every((k) => this.edits.has(k));
    this.edits = edits;
    if (same) this.stage.redraw("overlay");
    else this.draw();
  }

  /** Changes the shapes of labels as one step to undo. Without data, a label is removed. */
  apply(edits: ReadonlyMap<string, ShapeData | null>, merge?: string): void {
    this.session.change((draft) => {
      for (const [id, data] of edits) {
        const label = draft.get(id);
        if (!label) continue;
        if (data)
          draft.put({
            ...label,
            data: this.projection.write(label, data),
            attributes: this.projection.attributes?.(label, data) ?? label.attributes,
          } as Label);
        else {
          const left = this.projection.gone?.(label);
          if (left) draft.put({ ...label, data: left } as Label);
          else draft.remove(id);
        }
      }
    }, merge);
    this.preview(new Map());
  }

  /** The data of a label with this shape in the picture that is shown now. */
  fresh(data: ShapeData): Label["data"] {
    return this.projection.fresh(data);
  }

  /** Gives labels other shapes, also of another kind, as one step to undo. */
  reshape(edits: ReadonlyMap<string, { kind: ShapeKind; data: ShapeData } | null>): void {
    this.session.change((draft) => {
      for (const [id, shape] of edits) {
        const label = draft.get(id);
        if (label && shape)
          draft.put({
            ...label,
            kind: shape.kind,
            data: this.projection.fresh(shape.data),
          } as Label);
      }
    });
  }

  /** Shows labels moved by a distance, keeping them in the picture. */
  previewMove(ids: ReadonlySet<string>, dx: number, dy: number): void {
    const bounds = this.boundsOf(ids);
    if (!bounds) return;
    const started = this.shift?.ids === ids;
    const free = [...ids].every((id) => this.leaves(id) && this.byId.get(id)?.kind !== "mask");
    const [x, y] = keepInside(bounds, dx, dy, free ? grown(this.picture, 1) : this.picture);
    this.shift = { ids, dx: x, dy: y };
    if (started) this.stage.redraw("overlay");
    else this.draw();
  }

  endMove(keep: boolean, merge?: string): void {
    const shift = this.shift;
    this.shift = null;
    if (shift && keep && (shift.dx || shift.dy)) {
      const edits = new Map<string, ShapeData | null>();
      for (const id of shift.ids) {
        const shape = this.byId.get(id);
        if (!shape) continue;
        edits.set(
          id,
          shape.kind === "mask"
            ? moveMask(shape.data, shift.dx, shift.dy)
            : moved(shape.kind, shape.data as never, shift.dx, shift.dy),
        );
      }
      this.apply(edits, merge);
    } else this.draw();
  }

  /** Moves the selected labels, for the arrow keys. Without any it is the picture that moves. */
  nudge(dx: number, dy: number): void {
    const { stage } = this;
    const ids = new Set(this.selected.map((s) => s.id));
    if (!ids.size) {
      const { x, y } = stage.view;
      return stage.moveTo({ ...stage.view, x: x - dx * STRIDE, y: y - dy * STRIDE });
    }
    if (this.session.state.readOnly) return;
    this.previewMove(ids, dx, dy);
    this.endMove(true, "nudge");
  }

  /** Moves the right or the lower edge of the selected boxes, for those who draw with keys. */
  stretch(dx: number, dy: number): void {
    const edits = new Map<string, ShapeData>();
    for (const { id, kind, data } of this.selected) {
      if (kind !== "bbox") continue;
      const box = data as Payloads["bbox"];
      if (box.w + dx < 1 || box.h + dy < 1) continue;
      const handle = [dx ? 1 : 0, dy ? 1 : 0] as const;
      const [x, y] = handleAt(box, handle);
      const [right, down] = rotate([dx, dy], [0, 0], box.r ?? 0);
      edits.set(id, resized(box, handle, this.inside([x + right, y + down], id)));
    }
    if (edits.size && !this.session.state.readOnly) this.apply(edits, "stretch");
  }

  /** Puts a box into the middle of what is in sight, for those who draw with keys. */
  placeBox(): void {
    const { width, height } = this.stage.room;
    const seen = visiblePart(this.stage.view, width, height);
    const [a, b] = [this.inside([seen.x0, seen.y0]), this.inside([seen.x1, seen.y1])];
    const at = (share: number): Point =>
      this.inside([a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share]);
    this.create("bbox", boxFrom(at(0.4), at(0.6)));
  }

  boundsOf(ids: Iterable<string>): Bounds | null {
    let all: Bounds | null = null;
    for (const id of ids) {
      const shape = this.byId.get(id);
      if (shape) all = all ? union(all, formOf(shape).bounds) : formOf(shape).bounds;
    }
    return all;
  }

  private get picture(): Bounds {
    return { x0: 0, y0: 0, x1: this.stage.width, y1: this.stage.height };
  }

  /** Whether the class of a label, or else the active one, lets shapes leave the picture. */
  private leaves(id?: string): boolean {
    const { labels, activeClass } = this.session.state;
    const owner = id ? labels.get(id)?.class_id : activeClass;
    return !!this.classes.get(owner ?? "")?.beyond_edges;
  }

  /** The closest place where a point may be, for a label or for a new one of the active class. */
  inside([x, y]: Point, id?: string): Point {
    const { x0, y0, x1, y1 } = this.leaves(id) ? grown(this.picture, 1) : this.picture;
    return [round(clamp(x, x0, x1)), round(clamp(y, y0, y1))];
  }

  /**
   * The closest corner or edge of another shape, when snapping is on.
   *
   * @param except The label that is being changed.
   */
  snapped(point: Point, except?: string): Point {
    if (!this.state.snap) return this.inside(point, except);
    const reach = this.px(9);
    let best: Point | null = null;
    let least = reach;
    let onEdge: Point | null = null;
    let leastEdge = reach;
    const box = around([point]);
    const close = {
      x0: box.x0 - reach,
      y0: box.y0 - reach,
      x1: box.x1 + reach,
      y1: box.y1 + reach,
    };
    for (const shape of this.shapes) {
      if (shape.id === except || shape.kind === "keypoints" || shape.kind === "mask") continue;
      if (!overlaps(formOf(shape).bounds, close)) continue;
      const nearest = nearestOnOutline(shape, point);
      if (!nearest || nearest.distance > reach) continue;
      if (nearest.distance < leastEdge) [leastEdge, onEdge] = [nearest.distance, nearest.at];
      for (const corner of cornersOf(shape)) {
        const d = Math.hypot(corner[0] - point[0], corner[1] - point[1]);
        if (d < least) [least, best] = [d, corner];
      }
    }
    return this.inside(best ?? onEdge ?? point, except);
  }

  copy(): number {
    const { labels } = this.session.state;
    const chosen = this.selected.flatMap((s) => labels.get(s.id) ?? []);
    if (chosen.length)
      clipboard = chosen.map(({ class_id, kind, attributes }, i) => ({
        class_id,
        kind,
        attributes,
        data: this.selected[i]!.data,
      })) as typeof clipboard;
    this.store.setState({ copied: clipboard.length });
    return chosen.length;
  }

  /** Pastes what was copied, a little aside when it would cover the original. */
  paste(): void {
    if (this.session.state.readOnly) return;
    const fitting = clipboard.filter((c) => this.classes.get(c.class_id)?.kinds.includes(c.kind));
    if (!fitting.length) return;
    const covers = fitting.some((c) => this.shapes.some((s) => s.data === c.data));
    const aside = covers ? Math.max(1, Math.round(this.px(14))) : 0;
    const together = `paste:${Date.now()}`;
    const ids = fitting.map(({ data, kind, ...rest }) => {
      const shape = data as ShapeData;
      const to =
        kind === "mask"
          ? (moveMask(shape as never, aside, aside) ?? shape)
          : moved(kind as Exclude<ShapeKind, "mask">, shape as never, aside, aside);
      return this.add({ ...rest, kind }, to, together);
    });
    this.session.select(ids);
  }

  // --- Tools ---------------------------------------------------------------------------------

  get tool(): Tool {
    return this.tools.get(this.state.tool) ?? this.select;
  }

  /** Whether some class allows what a tool makes. */
  canUse(tool: Tool): boolean {
    return (
      !tool.makes.length ||
      [...this.classes.values()].some((c) => tool.makes.some((k) => c.kinds.includes(k)))
    );
  }

  /** Chooses a tool, and a class it can draw when the active one does not allow it. */
  pickTool(name: ToolName): void {
    const tool = this.tools.get(name);
    if (tool && !this.canUse(tool)) return;
    if (this.tool.settle) void this.tool.settle();
    else this.tool.cancel();
    if (tool?.makes.length && !this.classFor(...tool.makes)) {
      const fitting = [...this.classes.values()].find((c) =>
        tool.makes.some((k) => c.kinds.includes(k)),
      );
      if (fitting) this.session.store.setState({ activeClass: fitting.id });
    }
    if (this.tool.makes.length) this.inHand = this.state.tool;
    this.session.setDrawing(!!tool?.makes.length);
    this.store.setState({ tool: name, alt: false });
    this.onTool?.(tool);
    this.remember();
    this.stage.redraw("overlay");
    this.tell();
  }

  private remember(): void {
    if (this.tool.passing) return;
    const { activeClass, workspace } = this.session.state;
    used = { project: workspace.project.id, tool: this.state.tool, classId: activeClass };
  }

  /** Somebody chose a class: get a tool ready that can draw it, as most in this task are drawn. */
  toolFor(classId: string): void {
    const owner = this.classes.get(classId);
    const fits = (tool?: Tool) => tool?.makes.some((k) => owner?.kinds.includes(k));
    if (!owner || fits(this.tool)) return;
    const there = [...this.session.state.labels.values()].map((l) => l.kind);
    const uses = (kind: Kind) => there.filter((k) => k === kind).length;
    for (const kind of owner.kinds.toSorted((a, b) => uses(b) - uses(a))) {
      for (const [name, tool] of this.tools) if (tool.makes[0] === kind) return this.pickTool(name);
    }
  }

  /** Updates the hint and the cursor after a tool did something. */
  tell(): void {
    const { readOnly, linking, linkMode } = this.session.state;
    const { acting: tool, state } = this;
    const click = state.touch ? "Tap" : "Click";
    const own = tool.busy ? tool.hint : (this.parts?.advice ?? tool.hint);
    const hint = readOnly ? "" : linkMode ? linkHint(linkMode, !!linking, click) : own;
    const buttons = (!readOnly && tool.buttons) || NO_BUTTONS;
    const next = { hint, busy: tool !== this.select && tool.busy, alt: state.alt && !!buttons.alt };
    const same = (["finish", "skip", "alt"] as const).every(
      (key) => buttons[key] === state.buttons[key],
    );
    if (!same || hint !== state.hint || next.busy !== state.busy || next.alt !== state.alt)
      this.store.setState({ ...next, buttons });
    this.stage.redraw("overlay");
    this.stage.refreshCursor();
  }

  /**
   * The tool that a click would go to. Holding Cmd or Ctrl selects for a moment, and the corners
   * of the selected label can always be dragged, so a box can be corrected right after drawing. The
   * sides of a box can when somebody chose it.
   */
  private toolAt(event: StageEvent): Tool {
    const { tool } = this;
    if (tool.busy) return tool;
    const { linkMode } = this.session.state;
    const corrects = this.select.grabs(event);
    if (!event.mod && !linkMode && !corrects && this.parts?.takes(event)) return this.parts;
    if (tool === this.select) return tool;
    if (event.mod || linkMode) return this.select;
    const { selected } = this;
    // With a finger, one more tap to change the tool is one too many.
    const drags =
      this.options.dragsSelected ||
      (event.touch && selected.every((s) => tool.makes.includes(s.kind)));
    if (drags && tool.makes[0] !== "mask" && !event.alt) {
      const onIt = corrects || selected.some((s) => contains(s, event.point));
      if (onIt && selected.every((s) => s.kind !== "mask")) return this.select;
    }
    // A brush goes over everything, and an outline may begin at the corner of its neighbor.
    const isOwn = selected.some((s) => tool.makes.includes(s.kind));
    const passes = tool.makes[0] === "mask" || (tool.makes.includes("mask") && isOwn);
    return corrects && !passes ? this.select : tool;
  }

  /** The same, also for people who only look: they can choose a label, and what is in it. */
  private toolFrom(event: StageEvent): Tool {
    if (!this.session.state.readOnly) return this.toolAt(event);
    return this.parts?.takes(event) ? this.parts : this.select;
  }

  get panning(): boolean {
    return this.state.tool === "pan" || !(this.draws || this.state.touch);
  }

  /** There is nothing to draw, or it is a page to read and the finger is not on what is selected. */
  scrollsAt(event: StageEvent): boolean {
    if (this.session.state.readOnly || !this.draws) return true;
    if (!(this.stage.scrolls || this.options.hasSlices) || this.tool !== this.select) return false;
    if (this.parts?.takes(event)) return !this.select.grabs(event) && !this.parts.drags(event);
    const { selected } = this.session.state;
    return !this.select.grabs(event) && !this.under(event.point).some((s) => selected.has(s.id));
  }

  get aim(): Point | null {
    return this.holding?.aim ?? null;
  }

  get cursor(): string {
    if (this.session.state.readOnly) return this.session.state.hovered ? "pointer" : "default";
    return (this.holding ?? this.near ?? this.tool).cursor;
  }

  /** Whether a right click here opens the menu for the selected labels. */
  hasMenu(point: Point): boolean {
    const { tool } = this;
    if (this.session.state.readOnly || tool.usesRight || tool.busy) return false;
    return !this.select.jointAt(point) && this.under(point).length > 0;
  }

  down(given: StageEvent): void {
    const event = this.state.alt ? { ...given, alt: true } : given;
    this.pointer = event.point;
    if (event.right || event.touch) this.store.setState({ asked: event.point });
    if (event.right && !this.tool.usesRight) {
      if (!this.tool.busy && this.select.hide(event.point)) return this.tell();
      // The menu is about what lies under the pointer, or about everything that is selected.
      const under = this.under(event.point);
      if (this.tool.busy || under.some((s) => this.session.state.selected.has(s.id))) return;
      this.session.select(under[0] ? [under[0].id] : []);
      return this.tell();
    }
    this.holding = this.toolFrom(event);
    this.holding.down(event);
    this.tell();
  }

  move(given: StageEvent, held: boolean): void {
    const event = this.state.alt ? { ...given, alt: true } : given;
    this.pointer = event.point;
    const tool = held ? this.holding : this.toolFrom(event);
    this.near = held || tool === this.tool ? null : tool;
    tool?.move(event, held);
    this.stage.redraw("overlay");
  }

  up(given: StageEvent): void {
    const event = this.state.alt ? { ...given, alt: true } : given;
    const tool = this.holding;
    this.holding = null;
    tool?.up(event);
    if (event.touch) this.pointer = null; // a finger that is gone points at nothing
    this.tell();
  }

  double(event: StageEvent): void {
    this.toolFrom(event).double?.(event);
    this.tell();
  }

  leave(): void {
    this.pointer = null;
    this.holding?.release?.();
    this.holding = null;
    this.near = null;
    this.parts?.cancel();
    this.select.cancel();
    this.session.hover(null);
    this.tell();
  }

  /** Escape gives up what is being drawn, then the selection, then the tool. */
  escape(): void {
    if (this.holding || this.tool.busy) {
      (this.holding ?? this.tool).cancel();
      this.holding = null;
    } else if (this.session.state.selected.size) this.session.select([]);
    else this.pickTool("select");
    this.tell();
  }

  /** Whether there is something to give up. */
  get canEscape(): boolean {
    const { holding, tool, state, session } = this;
    return !!holding || tool.busy || session.state.selected.size > 0 || state.tool !== "select";
  }

  /** A corner that was tapped comes before what the tool has to offer. */
  private get acting(): Tool {
    return this.select.buttons.skip ? this.select : this.tool;
  }

  /** One of the buttons that stand in for keys. */
  press(button: "finish" | "skip"): void {
    this.acting[button]?.();
    this.tell();
  }

  /** Gives up what the buttons are about, but not what is selected. */
  dismiss(): void {
    const { acting } = this;
    if (acting.busy || acting === this.select) acting.cancel();
    else this.pickTool("select");
    this.store.setState({ alt: false });
    this.tell();
  }

  /** Whether Enter belongs to what is being drawn. */
  get takesEnter(): boolean {
    return this.tool.busy || this.state.tool === "brush" || !!this.state.buttons.finish;
  }
  enter(): void {
    this.tool.finish?.();
    this.tell();
  }

  /** Backspace, and undo while something is being drawn. Returns whether it was used. */
  back(): boolean {
    if (!this.tool.busy || !this.tool.back) return false;
    this.tool.back();
    this.tell();
    return true;
  }

  /** Leaves out the next point of a skeleton, also the first. Returns whether there is one. */
  skip(): boolean {
    if (this.tool === this.select || !this.tool.skip) return false;
    this.tool.skip();
    this.tell();
    return true;
  }

  /** Deletes the corner under the pointer, or else what is selected. */
  delete(): void {
    if (this.session.state.readOnly || this.select.removeCorner()) return;
    this.session.remove(this.session.state.selected);
  }

  /** Leaves only what is selected in sight, or shows everything again. */
  alone(): void {
    const { hidden, selected } = this.session.state;
    if (hidden.size) return this.session.store.setState({ hidden: new Set() });
    const others = this.shapes.filter((s) => s.look !== "ghost" && !selected.has(s.id));
    if (selected.size) this.session.hide(others.map((s) => s.id));
  }

  selectAll(): void {
    this.session.select(this.byId.keys());
  }

  /** Whether Tab has somewhere to go here. If not, it leads to the buttons as on every page. */
  get hasNext(): boolean {
    return this.byId.size > 0 || (this.tool !== this.select && !!this.tool.skip);
  }

  /** Selects the next label in reading order, to go through them one by one. */
  step(by: 1 | -1): void {
    const ids = [...this.byId.keys()];
    const last = [...this.session.state.selected].at(-1);
    const at = last ? ids.indexOf(last) : by > 0 ? -1 : 0;
    const id = ids[(at + by + ids.length) % ids.length];
    if (!id) return;
    this.session.select([id]);
    this.reveal([id]);
  }

  /** Selects a label and shows it large enough to judge it, above what covers the lower edge. */
  study(id: string, covered: number): void {
    this.session.select([id]);
    const bounds = this.boundsOf([id]);
    if (bounds) this.stage.bring(bounds, covered);
  }

  /** Goes to a label that is mostly out of sight, or only a dot. False when it is not here. */
  show(id: string): boolean {
    const bounds = this.boundsOf([id]);
    if (!bounds) return false;
    const { view, room } = this.stage;
    const seen = visiblePart(view, room.width, room.height);
    const size = Math.max(bounds.x1 - bounds.x0, bounds.y1 - bounds.y0) * view.scale;
    if ((size && size < DOT) || shareWithin(bounds, seen) < 0.5) this.stage.reveal(bounds);
    return true;
  }

  reveal(ids: Iterable<string>): void {
    const bounds = this.boundsOf(ids);
    if (bounds) this.stage.reveal(bounds);
  }

  /**
   * Shows labels large enough to judge them, also those that are not among the ones here.
   *
   * @param at How they are read on the picture that is about to come.
   * @param isClose As for the stage, and so is `covered`.
   */
  bring(
    labels: Iterable<Label>,
    at: Projection = this.projection,
    isClose = false,
    covered = 0,
  ): void {
    let all: Bounds | null = null;
    for (const label of labels) {
      const data = at.read(label);
      if (!data) continue;
      const { bounds } = formOf({ kind: label.kind, data } as Shape);
      all = all ? union(all, bounds) : bounds;
    }
    if (all) this.stage.bring(all, covered, isClose);
  }

  fitSelection(): void {
    const bounds = this.boundsOf(this.session.state.selected);
    if (bounds) this.stage.zoomInto(bounds);
    else this.stage.showAll();
  }

  // --- Drawing on top ------------------------------------------------------------------------

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { hovered, selected } = this.session.state;
    const { fill } = this.state.look;
    const seen = visiblePart(view, size.width, size.height);
    const marked: Shape[] = [];
    const show = (id: string, chosen: boolean) => {
      const shape = this.shape(id);
      if (!shape || this.taken.has(id)) return;
      const by = this.shift?.ids.has(id) ? this.shift : null;
      if (!by && !overlaps(formOf(shape).bounds, seen)) return;
      const at = by ? moveView(view, by.dx, by.dy) : view;
      // While it moves it is not on the layer below, so it needs its own filling here.
      const lone = by || this.edits.has(id);
      const strong = shape.kind === "mask" ? fill * 3 : fill;
      drawMarked(ctx, shape, at, size.ratio, { selected: chosen, fill: lone ? strong : fill });
      marked.push(shape);
    };
    if (this.state.gaps !== null) {
      inPicture(ctx, view, size.ratio);
      this.gaps.paint(ctx, this.stage.width, this.stage.height);
    }
    this.extra?.(ctx, view, size);
    for (const id of selected) show(id, !this.isDone(id));
    for (const id of [...this.edits.keys(), ...(this.shift?.ids ?? [])])
      if (!selected.has(id)) show(id, false);
    if (hovered && !selected.has(hovered) && !this.tool.busy) show(hovered, false);
    for (const id of this.sameAs(marked)) show(id, false);
    const ghosts = this.paintGhosts(ctx, view, size);
    if (!this.shift && !this.edits.size) this.paintLinks(ctx, view, size);
    if (!this.shift && !this.edits.size && !this.state.look.names) {
      const under = this.underDrawing();
      if (under && !marked.includes(under)) marked.push(under);
      const { tags } = this.session.state;
      const named = [...ghosts, ...marked]; // where there is no room for all, those of others count
      if (named.length <= 40) {
        for (const shape of named) if (!tags.has(shape.id)) drawName(ctx, shape, view, size);
        const versions = named.filter(({ id }) => tags.has(id));
        drawVersionNames(ctx, versions.map((s) => ({ ...s, name: tags.get(s.id)! })), view, size); // biome-ignore format: one line
      }
    }
    this.parts?.paint(ctx, view, size);
    if (!this.session.state.readOnly) {
      const isOnParts = !!this.parts && this.near === this.parts;
      if (this.tool !== this.select && !isOnParts) this.tool.paint(ctx, view, size);
      this.select.paint(ctx, view, size);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** What people said otherwise about what is under review. It is as strong as what is selected. */
  private paintGhosts(ctx: CanvasRenderingContext2D, view: View, size: StageSize): Shape[] {
    const { ghosts, comparing } = this.session.state;
    if (comparing || this.state.peeking) return [];
    const shapes = ghosts.flatMap((l) => this.shapeOf(this.projection, l, "ghost") ?? []);
    if (shapes.length) drawShapes(ctx, shapes, view, size, { fill: 0, names: false });
    return shapes;
  }

  /** With a tool in hand that draws, what is under the pointer says its class, but is not marked. */
  private underDrawing(): Shape | undefined {
    const { tool, pointer } = this;
    if (!pointer || tool === this.select || tool.busy || this.state.touch || this.panning) return;
    return this.under(pointer)[0];
  }

  /** The class of what is drawn next, at the pointer, because that is where people look. */
  paintAtPointer(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { tool, pointer } = this;
    if (this.session.state.readOnly) return;
    if (!pointer) return;
    const { places } = tool;
    if (tool.busy || tool.goesOn || this.near || this.state.touch) {
      if (places) tag(ctx, view, size, pointer, places);
      return;
    }
    const next = this.classes.size > 1 ? this.classFor(...tool.makes) : null;
    const words = [next?.name, places].filter(Boolean).join(": ");
    if (words) tag(ctx, view, size, pointer, words, next?.color);
  }

  /** The other labels of the things that some shapes are. */
  private sameAs(shapes: readonly Shape[]): Set<string> {
    const { labels, workspace } = this.session.state;
    const things = thingsIn(labels, workspace.label_schema);
    const others = new Set(shapes.flatMap((s) => things.get(s.id)?.ids ?? []));
    for (const { id } of shapes) others.delete(id);
    return others;
  }

  /** Arrows between labels that belong together. */
  private paintLinks(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { labels, selected, hovered, hidden, linking, workspace } = this.session.state;
    const middle = (id: string) => {
      const shape = this.byId.get(id);
      if (!shape) return null;
      const { x0, y0, x1, y1 } = formOf(shape).bounds;
      return toScreen(view, [(x0 + x1) / 2, (y0 + y1) / 2]);
    };
    for (const label of labels.values()) {
      if (label.kind !== "relation" || hidden.has(label.class_id)) continue;
      if (this.unlinked.has(label.class_id)) continue;
      const { source, target } = label.data;
      const [from, to] = [middle(source), middle(target)];
      if (!from || !to) continue;
      const type = workspace.label_schema.relations?.find((r) => r.id === label.class_id);
      const chosen = [source, target].some((id) => selected.has(id) || id === hovered);
      drawArrow(ctx, size, from, to, type?.color ?? "#171717", chosen ? type?.name : undefined);
    }
    const start = linking && middle(linking);
    if (start && this.pointer) drawArrow(ctx, size, start, toScreen(view, this.pointer), INK);
  }

  toScreen(point: Point): Point {
    return toScreen(this.stage.view, point);
  }
  toPicture(point: Point): Point {
    return toPicture(this.stage.view, point);
  }
}

/** What the attributes of a new label of a class are. */
const startOf = (owner: ObjectClass): Label["attributes"] =>
  Object.fromEntries(
    (owner.attributes ?? []).flatMap((a) => (a.default != null ? [[a.id, a.default]] : [])),
  );

/** The view in which everything lies this far away, in pixels of the picture. */
function moveView(view: View, dx: number, dy: number): View {
  const [x, y] = toScreen(view, [dx, dy]);
  return { ...view, x, y };
}

function cornersOf(shape: Shape): Point[] {
  if (shape.kind === "polygon") return shape.data.rings.flat() as Point[];
  if (shape.kind === "polyline") return shape.data.points as Point[];
  const { x0, y0, x1, y1 } = formOf(shape).bounds;
  return shape.kind === "bbox" && !shape.data.r
    ? [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ]
    : [];
}
