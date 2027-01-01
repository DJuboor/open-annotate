/**
 * Selecting, moving and correcting. Dragging moves what is already selected; anywhere else it
 * draws a frame that selects everything inside. That way nobody moves a label by accident. Joints
 * are the exception, because one that is small and in the way is meant when somebody drags it.
 */
import { fitted } from "../../table/grid";
import type { Payloads } from "../../types";
import type { Board, Buttons, Tool } from "../board";
import {
  ACTIVE,
  contains,
  drawHandle,
  formOf,
  HANDLE,
  INK,
  isDark,
  toScreen,
  type View,
} from "../draw";
import {
  type Bounds,
  boxFrom,
  centerOf,
  corners,
  HANDLES,
  type Handle,
  handleAt,
  nearestOnOutline,
  type Point,
  resized,
  rotate,
  round,
  type Shape,
  type ShapeData,
  toSegment,
  within,
} from "../geometry";
import type { StageEvent, StageSize } from "../stage";

/** Something of the selected label that can be dragged. */
type Grip =
  | { type: "side"; handle: Handle }
  | { type: "turn" }
  | { type: "corner"; line: number; at: number }
  | { type: "edge"; line: number; after: number; point: Point }
  | { type: "joint"; id: string };

type Drag =
  /** off is how far from the middle of the handle it was taken. */
  | { type: "grip"; shape: Shape; grip: Grip; off: Point }
  | { type: "move"; ids: ReadonlySet<string> }
  | { type: "frame"; to: Point; add: boolean };

const REACH = 7;
const SLIP = 3; // how far from a corner a press still means it, when it could mean the next label
const TURN = 24; // how far above a box the handle to turn it is
const SMALL = 22; // boxes smaller than this on screen have no handle to turn them
const ARROWS = ["ns-resize", "nesw-resize", "ew-resize", "nwse-resize"];

export class SelectTool implements Tool {
  readonly makes = [];
  private grip: Grip | null = null;
  /** The edge under the pointer that a drag would take, of a box that is not selected. */
  private near: { shape: Shape; grip: Grip } | null = null;
  private drag: Drag | null = null;
  private from: StageEvent | null = null;
  private moved = false;
  /** Where the handle went that is being dragged. */
  private dragged: Point | null = null;
  /** Where the last click was, to reach what lies below when clicking there again. */
  private clicked: Point | null = null;

  constructor(private readonly board: Board) {}

  get busy(): boolean {
    return this.drag !== null;
  }

  get hint(): string {
    const chosen = this.board.selected;
    const only = chosen.length === 1 ? chosen[0]!.kind : null;
    if (this.board.state.touch) {
      if (this.point) return "";
      if (!only && this.board.stage.scrolls) return "Tap a label. One finger scrolls";
      if (only === "polygon" || only === "polyline")
        return "Drag a point, or an edge to add one. Tap a point to remove it";
      return only === "keypoints" ? "Drag a point, or tap it to mark it as hidden" : "";
    }
    const { playKeys, hasSlices } = this.board.options;
    const arrows = playKeys || hasSlices ? "Alt+arrow keys" : "Arrow keys";
    if (only === "polygon" || only === "polyline")
      return "Drag a point to move it, or an edge to add one. Alt+click removes a point";
    if (only === "bbox" || only === "table")
      return `Drag an edge to resize, inside to move. ${arrows} move by a pixel`;
    if (only === "keypoints")
      return "Drag a point to move it. Right-click or Alt+click it when it is hidden";
    return chosen.length ? `Drag to move. ${arrows} move by a pixel` : "";
  }

  /** The corner or joint that somebody tapped, to do something with it. */
  private get point(): Extract<Grip, { type: "corner" | "joint" }> | null {
    const { grip, drag } = this;
    if (!this.board.state.touch || drag) return null;
    return grip?.type === "corner" || grip?.type === "joint" ? grip : null;
  }

  get buttons(): Buttons {
    const { point } = this;
    if (!point) return {};
    if (point.type === "corner") return { skip: "Remove the point" };
    const joints = this.only()?.data as Payloads["keypoints"] | undefined;
    const isHidden = joints?.points[point.id]?.[2] === 1;
    return { skip: "Remove the point", finish: isHidden ? "Mark as visible" : "Mark as hidden" };
  }

  /** The buttons above, for the point that was tapped. */
  skip(): void {
    this.removeCorner();
  }

  finish(): void {
    const [shape, { point }] = [this.only(), this];
    if (shape && point) this.toggle(shape, point);
  }

  get aim(): Point | null {
    return this.drag?.type === "grip" && this.moved ? this.dragged : null;
  }

  get cursor(): string {
    if (this.drag?.type === "move") return "grabbing";
    const grip = this.grip ?? this.near?.grip;
    if (grip?.type === "side") {
      const box = (this.grip ? this.only() : this.near?.shape)?.data as
        | Payloads["bbox"]
        | undefined;
      const [x, y] = grip.handle;
      const angle = (Math.atan2(x, -y) * 180) / Math.PI + (box?.r ?? 0);
      return ARROWS[((Math.round(angle / 45) % 4) + 4) % 4]!;
    }
    if (grip?.type === "turn") return "grab";
    if (grip?.type === "edge") return "copy";
    if (grip) return "move";
    const { hovered, selected } = this.board.session.state;
    if (hovered) return selected.has(hovered) ? "move" : "pointer";
    return "default";
  }

  private only(): Shape | null {
    const { selected } = this.board.session.state;
    if (selected.size !== 1) return null;
    return this.board.shape([...selected][0]!) ?? null;
  }

  /** Whether the pointer is on a handle of the selected label, or on a side of a chosen box. */
  grabs(event: StageEvent): boolean {
    const shape = this.only();
    // Beside a label just drawn, or a little on it, people start the next one.
    const isDone = !!shape && this.board.isDone(shape.id);
    const grip = this.gripAt(event, shape, isDone ? this.board.px(SLIP) : undefined);
    this.grip = grip;
    if (grip?.type === "side") return !isDone || (grip.handle[0] !== 0 && grip.handle[1] !== 0);
    return grip !== null && grip.type !== "edge";
  }

  private gripAt(
    { point }: Pick<StageEvent, "point">,
    shape = this.only(),
    reach = this.board.reach(REACH),
  ): Grip | null {
    const { readOnly, linkMode } = this.board.session.state;
    // While labels are linked, a click means the label, however close it is to a handle.
    if (!shape || readOnly || linkMode) return null;
    const near = ([x, y]: Point) => Math.hypot(x - point[0], y - point[1]) < reach;
    switch (shape.kind) {
      case "bbox":
      case "table": {
        const box: Payloads["bbox"] = shape.data;
        const turns = this.board.tool === this && this.canTurn(box);
        if (turns && near(this.turner(box))) return { type: "turn" };
        // A small box can still be moved: inside it, the handles leave room in the middle.
        const most = contains(shape, point) ? Math.min(reach, Math.min(box.w, box.h) / 3) : reach;
        const away = (handle: Handle) => {
          const [x, y] = handleAt(box, handle);
          return Math.hypot(x - point[0], y - point[1]);
        };
        const [handle] = HANDLES.filter((h) => h[0] && h[1] && away(h) < most).sort(
          (a, b) => away(a) - away(b),
        );
        if (handle) return { type: "side", handle };
        const c = corners(box);
        const sides: Handle[] = [
          [0, -1],
          [1, 0],
          [0, 1],
          [-1, 0],
        ];
        for (let i = 0; i < 4; i++) {
          if (toSegment(point, c[i]!, c[(i + 1) % 4]!).distance <= most * 0.7)
            return { type: "side", handle: sides[i]! };
        }
        return null;
      }
      case "polygon":
      case "polyline": {
        const lines = shape.kind === "polygon" ? shape.data.rings : [shape.data.points];
        let best: Grip | null = null;
        let least = reach;
        lines.forEach((points, line) => {
          points.forEach(([x, y], at) => {
            const d = Math.hypot(x - point[0], y - point[1]);
            if (d <= least) [least, best] = [d, { type: "corner", line, at }];
          });
        });
        if (best) return best;
        const edge = nearestOnOutline(shape, point);
        return edge && edge.distance <= reach * 0.7
          ? { type: "edge", line: edge.line, after: edge.after, point: edge.at }
          : null;
      }
      case "keypoints": {
        const id = nearestJoint(shape, point, reach);
        return id === null ? null : { type: "joint", id };
      }
      default:
        return null;
    }
  }

  private canTurn(box: Payloads["bbox"]): boolean {
    return Math.min(box.w, box.h) >= this.board.px(SMALL);
  }

  private turner(box: Payloads["bbox"]): Point {
    const [cx, cy] = centerOf(box);
    const above = this.board.px(this.board.state.touch ? TURN * 1.7 : TURN);
    return rotate([cx, box.y - above], [cx, cy], box.r ?? 0);
  }

  /**
   * Something of a label that is not selected yet, but plainly in sight, so people drag it: a joint,
   * or an edge of a box. Inside of what is selected, dragging moves that.
   */
  private freeGrip(event: StageEvent, under: Shape[]): { shape: Shape; grip: Grip } | null {
    const { selected, readOnly, linkMode } = this.board.session.state;
    const [shape] = under;
    if (!shape || selected.has(shape.id) || readOnly || linkMode || event.shift) return null;
    if (shape.kind === "keypoints") {
      const id = nearestJoint(shape, event.point, this.board.reach(REACH));
      return id === null ? null : { shape, grip: { type: "joint", id } };
    }
    // A finger is too large to mean an edge by it.
    const isBox = shape.kind === "bbox" || shape.kind === "table";
    if (!isBox || event.touch || this.isOnSelected(event, under)) return null;
    const grip = this.gripAt(event, shape);
    return grip?.type === "side" ? { shape, grip } : null;
  }

  private isOnSelected({ point }: StageEvent, under: Shape[]): boolean {
    const { selected } = this.board.session.state;
    return (
      under.some((s) => selected.has(s.id)) || this.board.selected.some((s) => contains(s, point))
    );
  }

  /** Where a handle is, so that it stays under the pointer the way it was taken. */
  private placeOf(shape: Shape, grip: Grip): Point | null {
    if (grip.type === "side" && grip.handle[0] && grip.handle[1])
      return handleAt(shape.data as Payloads["bbox"], grip.handle);
    if (grip.type === "joint") {
      const joint = (shape.data as Payloads["keypoints"]).points[grip.id]!;
      return [joint[0], joint[1]];
    }
    if (grip.type !== "corner") return null;
    const data = shape.data as Payloads["polygon"] | Payloads["polyline"];
    return ("rings" in data ? data.rings[grip.line]! : data.points)[grip.at] as Point;
  }

  down(event: StageEvent): void {
    const { board } = this;
    this.from = event;
    this.moved = false;
    this.drag = null;
    this.grip = this.gripAt(event);
    const shape = this.only();
    if (this.grip && shape) {
      if (event.alt && this.toggle(shape, this.grip)) this.from = null;
      else this.hold(shape, this.grip, event);
      return;
    }
    const { selected, readOnly } = board.session.state;
    const under = board.under(event.point);
    const free = this.freeGrip(event, under);
    if (free) {
      board.session.select([free.shape.id]);
      this.hold(free.shape, free.grip, event);
    } else if (this.isOnSelected(event, under) && !readOnly && !event.shift)
      this.drag = { type: "move", ids: new Set(selected) };
    else this.drag = { type: "frame", to: event.point, add: event.shift };
  }

  private hold(shape: Shape, grip: Grip, { point }: StageEvent): void {
    const at = this.placeOf(shape, grip) ?? point;
    this.grip = grip;
    this.drag = { type: "grip", shape, grip, off: [at[0] - point[0], at[1] - point[1]] };
  }

  move(event: StageEvent, held: boolean): void {
    const { board, from, drag } = this;
    if (!held || !from || !drag) {
      const under = board.under(event.point);
      this.grip = this.gripAt(event);
      this.near = this.grip ? null : this.freeGrip(event, under);
      board.session.hover(this.grip ? null : (under[0]?.id ?? null));
      return;
    }
    const far = Math.hypot(event.screen[0] - from.screen[0], event.screen[1] - from.screen[1]);
    if (!this.moved && far < 4) return;
    this.moved = true;
    const [dx, dy] = [event.point[0] - from.point[0], event.point[1] - from.point[1]];
    if (drag.type === "move") {
      const straight = event.shift ? (Math.abs(dx) > Math.abs(dy) ? [dx, 0] : [0, dy]) : [dx, dy];
      board.previewMove(drag.ids, straight[0]!, straight[1]!);
    } else if (drag.type === "frame") {
      this.drag = { ...drag, to: event.point };
    } else {
      board.preview(new Map([[drag.shape.id, this.changed(drag, event)]]));
    }
  }

  up(event: StageEvent): void {
    const { board, drag, from } = this;
    this.drag = null;
    this.from = null;
    if (!drag || !from) return;
    if (drag.type === "grip") {
      if (this.moved) board.apply(new Map([[drag.shape.id, this.changed(drag, event)]]));
      // A finger that only tapped a point has chosen it.
      if (!event.touch || this.moved) this.grip = event.touch ? null : this.gripAt(event);
    } else if (drag.type === "move" && this.moved) {
      board.endMove(true);
    } else if (drag.type === "frame" && this.moved) {
      const [a, b] = [from.point, drag.to];
      const frame: Bounds = {
        x0: Math.min(a[0], b[0]),
        y0: Math.min(a[1], b[1]),
        x1: Math.max(a[0], b[0]),
        y1: Math.max(a[1], b[1]),
      };
      const inside = board.shapes.filter(
        (s) => s.look !== "ghost" && within(formOf(s).bounds, frame),
      );
      board.session.select(
        inside.map((s) => s.id),
        drag.add ? "add" : "replace",
      );
    } else this.click(from);
  }

  /** Selects what was clicked; clicking there again selects what lies below it. */
  click(event: StageEvent): void {
    const { session } = this.board;
    const under = this.board.under(event.point);
    const [x, y] = event.screen;
    const again =
      this.clicked &&
      Math.hypot(this.clicked[0] - x, this.clicked[1] - y) < (event.touch ? 14 : 5) &&
      under.length > 1;
    this.clicked = event.screen;
    if (event.shift) {
      if (under[0]) session.select([under[0].id], "toggle");
      return;
    }
    const current = under.findIndex((s) => session.state.selected.has(s.id));
    const next = again && current >= 0 ? under[(current + 1) % under.length] : under[0];
    session.select(next ? [next.id] : []);
  }

  double(event: StageEvent): void {
    const shape = this.board.under(event.point)[0];
    if (shape && !this.grip) this.board.reveal([shape.id]);
  }

  /** The shape after its grip was dragged to where the pointer is. */
  private changed(
    { shape, grip, off }: Extract<Drag, { type: "grip" }>,
    event: StageEvent,
  ): ShapeData {
    const { board } = this;
    const [x, y] = event.point;
    const to = board.snapped([x + off[0], y + off[1]], shape.id);
    this.dragged = grip.type === "turn" ? null : to;
    switch (grip.type) {
      case "side": {
        const how = { ratio: event.shift, center: event.alt };
        const box = resized(shape.data as Payloads["bbox"], grip.handle, to, how);
        return shape.kind === "table" ? fitted(shape.data, box) : box;
      }
      case "turn": {
        const box = shape.data as Payloads["bbox"];
        const [cx, cy] = centerOf(box);
        let angle = (Math.atan2(event.point[0] - cx, cy - event.point[1]) * 180) / Math.PI;
        if (event.shift) angle = Math.round(angle / 15) * 15;
        angle = round(((angle % 360) + 360) % 360);
        const { r: _, ...rest } = box;
        return angle ? { ...rest, r: angle } : rest;
      }
      case "corner":
      case "edge": {
        const data = shape.data as Payloads["polygon"] | Payloads["polyline"];
        const lines = "rings" in data ? data.rings : [data.points];
        const changed = lines.map((points, line) => {
          if (line !== grip.line) return points;
          return grip.type === "corner"
            ? points.with(grip.at, to)
            : points.toSpliced(grip.after + 1, 0, to);
        });
        return "rings" in data ? { ...data, rings: changed } : { ...data, points: changed[0]! };
      }
      case "joint": {
        const data = shape.data as Payloads["keypoints"];
        const seen = data.points[grip.id]![2];
        return { ...data, points: { ...data.points, [grip.id]: [...to, seen] } };
      }
    }
  }

  /** The joint of the selected body at a place. */
  jointAt(point: Point): Grip | null {
    const grip = this.gripAt({ point });
    return grip?.type === "joint" ? grip : null;
  }

  /** Right click: says that the joint there is hidden, or that it can be seen after all. */
  hide(point: Point): boolean {
    const [shape, joint] = [this.only(), this.jointAt(point)];
    return !!shape && !!joint && this.toggle(shape, joint);
  }

  /** Alt+click: removes a corner, or says whether a joint can be seen. */
  private toggle(shape: Shape, grip: Grip): boolean {
    if (grip.type === "corner") return this.withoutCorner(shape, grip.line, grip.at);
    if (grip.type !== "joint" || shape.kind !== "keypoints") return false;
    const [x, y, seen] = shape.data.points[grip.id]!;
    const points = { ...shape.data.points, [grip.id]: [x, y, seen === 2 ? 1 : 2] };
    this.board.apply(new Map([[shape.id, { ...shape.data, points } as ShapeData]]));
    return true;
  }

  private withoutCorner(shape: Shape, line: number, at: number): boolean {
    if (shape.kind === "polygon") {
      const rings = shape.data.rings.flatMap((ring, i) => {
        if (i !== line) return [ring];
        return ring.length > 3 ? [ring.toSpliced(at, 1)] : [];
      });
      this.board.apply(new Map([[shape.id, rings.length ? { ...shape.data, rings } : null]]));
    } else if (shape.kind === "polyline" && shape.data.points.length > 2) {
      const points = shape.data.points.toSpliced(at, 1);
      this.board.apply(new Map([[shape.id, { ...shape.data, points }]]));
    } else return false;
    this.grip = null;
    return true;
  }

  /** Removes the corner or joint under the pointer. Returns whether there was one. */
  removeCorner(): boolean {
    const shape = this.only();
    const { grip } = this;
    if (!shape || !grip || (!this.board.pointer && !this.point)) return false;
    if (grip.type === "corner") return this.withoutCorner(shape, grip.line, grip.at);
    if (grip.type === "joint" && shape.kind === "keypoints") {
      const { [grip.id]: _, ...points } = shape.data.points;
      const left = Object.keys(points).length ? { ...shape.data, points } : null;
      this.board.apply(new Map([[shape.id, left]]));
      this.grip = null;
      return true;
    }
    return false;
  }

  cancel(): void {
    if (this.drag?.type === "move") this.board.endMove(false);
    if (this.drag?.type === "grip") this.board.preview(new Map());
    this.drag = null;
    this.from = null;
    this.grip = null;
    this.near = null;
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { board, drag, from } = this;
    if (drag?.type === "frame" && from && this.moved) {
      const b = boxFrom(from.point, drag.to);
      const [x, y] = toScreen(view, [b.x, b.y]);
      ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
      ctx.fillStyle = "rgb(255 255 255 / 0.18)";
      ctx.fillRect(x, y, b.w * view.scale, b.h * view.scale * (view.tall ?? 1));
      for (const [color, wide] of [
        ["rgb(255 255 255 / 0.9)", 3],
        [ACTIVE, 1.5],
      ] as const) {
        ctx.strokeStyle = color;
        ctx.lineWidth = wide;
        ctx.strokeRect(x, y, b.w * view.scale, b.h * view.scale * (view.tall ?? 1));
      }
      return;
    }
    const shape = board.session.state.linkMode ? null : this.only();
    // The loupe shows where a finger is, and a handle there would cover the very place.
    if (board.state.touch && drag?.type === "grip") return;
    if (!shape || drag?.type === "move" || board.tool.busy) {
      if (!(drag?.type === "grip" && shape)) return;
    }
    const grip = drag?.type === "grip" ? drag.grip : this.grip;
    const isDone = board.isDone(shape.id);
    const { x0, y0, x1, y1 } = formOf(shape).bounds;
    const large = board.state.touch && Math.min(x1 - x0, y1 - y0) * view.scale > 48;
    const handle = (at: Point, options?: Parameters<typeof drawHandle>[4]) =>
      drawHandle(ctx, view, size.ratio, at, { hollow: shape.between, large, ...options });
    if (shape.kind === "bbox" || shape.kind === "table") {
      const box: Payloads["bbox"] = shape.data;
      if (this.canTurn(box) && board.tool === this) {
        const top = handleAt(box, [0, -1]);
        const at = this.turner(box);
        const [a, b] = [toScreen(view, top), toScreen(view, at)];
        ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
        ctx.beginPath();
        ctx.moveTo(...a);
        ctx.lineTo(...b);
        ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.strokeStyle = INK;
        ctx.lineWidth = 1;
        ctx.stroke();
        handle(at, { round: true, active: grip?.type === "turn" });
      }
      for (const h of HANDLES) {
        if (!h[0] || !h[1]) continue;
        const active = grip?.type === "side" && grip.handle[0] === h[0] && grip.handle[1] === h[1];
        if (active || !isDone) handle(handleAt(box, h), { active, angle: box.r ?? 0 });
      }
    } else if (shape.kind === "polygon" || shape.kind === "polyline") {
      const lines = shape.kind === "polygon" ? shape.data.rings : [shape.data.points];
      const total = lines.reduce((n, l) => n + l.length, 0);
      // With more points than there is room for, only the one under the pointer is shown.
      const room = ((x1 - x0 + y1 - y0) * 2 * view.scale) / (HANDLE * (large ? 6 : 3));
      if (total <= room && !isDone)
        for (const [line, points] of lines.entries())
          for (const [i, p] of points.entries())
            handle(p as Point, {
              round: true,
              active: grip?.type === "corner" && grip.line === line && grip.at === i,
            });
      else if (grip?.type === "corner") {
        const at = lines[grip.line]?.[grip.at]; // it may be gone, after undoing
        if (at) handle(at as Point, { round: true, active: true });
      }
      if (grip?.type === "edge" && !drag && board.tool === this)
        handle(grip.point, { round: true, active: true });
    } else if (shape.kind === "keypoints" && board.state.touch && !drag && board.tool === this) {
      for (const [id, [x, y]] of Object.entries(shape.data.points))
        handle([x, y], { round: true, active: grip?.type === "joint" && grip.id === id });
    } else if (shape.kind === "keypoints" && grip?.type === "joint") {
      const joint = shape.data.points[grip.id];
      const name = shape.skeleton?.points.find((p) => p.id === grip.id)?.name;
      if (joint) {
        handle([joint[0], joint[1]], { round: true, active: true });
        if (name)
          label(ctx, view, size, [joint[0], joint[1]], joint[2] === 1 ? `${name}, hidden` : name);
      }
    }
  }
}

/** The joint closest to a point: where two bodies touch, several are near. */
function nearestJoint(shape: Shape, [x, y]: Point, reach: number): string | null {
  let found: string | null = null;
  for (const [id, [jx, jy]] of Object.entries((shape.data as Payloads["keypoints"]).points)) {
    const away = Math.hypot(jx - x, jy - y);
    if (away <= reach) [found, reach] = [id, away];
  }
  return found;
}

/** A few words next to a point, or the name of a class with its color. */
export function label(
  ctx: CanvasRenderingContext2D,
  view: View,
  size: StageSize,
  at: Point,
  text: string,
  color?: string,
): void {
  const [x, y] = toScreen(view, at);
  ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
  ctx.font = '500 11px "Hanken Grotesk Variable", system-ui, sans-serif';
  ctx.textBaseline = "middle";
  const width = ctx.measureText(text).width + 12;
  const left = x + 14 + width > size.width ? x - 14 - width : x + 14;
  const top = Math.max(2, Math.min(y + 12, size.height - 22));
  ctx.fillStyle = color ?? "rgb(23 23 24 / 0.88)";
  ctx.beginPath();
  ctx.roundRect(left, top, width, 20, 4);
  ctx.fill();
  ctx.fillStyle = !color || isDark(color) ? "#fff" : "#111";
  ctx.fillText(text, left + 6, top + 10.5);
}
