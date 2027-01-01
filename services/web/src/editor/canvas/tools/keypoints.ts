/** Skeletons: click joint after joint in the order of the label schema. */
import type { Payloads } from "../../types";
import type { Board, Buttons, Tool } from "../board";
import { drawHandle, INK, toScreen, type View } from "../draw";
import type { Point } from "../geometry";
import type { StageEvent, StageSize } from "../stage";

type Joints = Payloads["keypoints"]["points"];

export class KeypointTool implements Tool {
  readonly makes = ["keypoints"] as const;
  readonly cursor = "crosshair";
  private joints: Joints = {};
  /** How many joints are done, including those that were left out. */
  private done = 0;
  private placing: string | null = null;

  constructor(private readonly board: Board) {}

  private get skeleton() {
    return this.board.classFor("keypoints")?.skeleton ?? null;
  }

  private get next() {
    return this.skeleton?.points[this.done];
  }

  get busy(): boolean {
    return this.done > 0 || this.placing !== null;
  }

  /** The right button places a hidden joint, unless it is asking for the menu of a label. */
  get usesRight(): boolean {
    const { pointer } = this.board;
    return this.busy || !pointer || !this.board.under(pointer).length;
  }

  get hint(): string {
    const { next, skeleton } = this;
    if (!next || !skeleton) return "";
    const { length } = skeleton.points;
    const what = next.name + (length > 1 ? ` (${this.done + 1} of ${length})` : "");
    if (this.board.state.touch) return `Tap: ${what}`;
    return `Click: ${what}. Right-click when it is hidden, Tab when it is not in the picture`;
  }

  get buttons(): Buttons {
    if (!this.next) return {};
    const done = this.busy ? { finish: "Done" } : {};
    return { alt: "Hidden", skip: "Leave it out", ...done };
  }

  /** The name of the joint, and how long the diameters are with it. */
  get places(): string {
    const { board, next, joints } = this;
    const name = this.placing ? "" : (next?.name ?? "");
    if (!this.busy || !board.pointer) return name;
    const points: Joints =
      this.placing || !next ? joints : { ...joints, [next.id]: [...board.pointer, 2] };
    const note = board.noteOf("keypoints", { points }, board.classFor("keypoints")?.id);
    return [name, note].filter(Boolean).join(": ");
  }

  get aim(): Point | null {
    const joint = this.placing && this.joints[this.placing];
    return joint ? [joint[0], joint[1]] : null;
  }

  down(event: StageEvent): void {
    const { next } = this;
    if (!next) return;
    this.placing = next.id;
    this.put(event);
  }

  private put(event: StageEvent): void {
    if (!this.placing) return;
    const hidden = event.alt || event.right;
    this.joints = {
      ...this.joints,
      [this.placing]: [...this.board.inside(event.point), hidden ? 1 : 2],
    };
  }

  move(event: StageEvent, held: boolean): void {
    if (held) this.put(event);
  }

  up(event: StageEvent): void {
    if (!this.placing) return;
    this.put(event);
    this.placing = null;
    this.forward();
    this.board.store.setState({ alt: false }); // the next one may well be in sight
  }

  release(): void {
    if (!this.placing) return;
    const { [this.placing]: _, ...rest } = this.joints;
    this.joints = rest;
    this.placing = null;
  }

  private forward(): void {
    this.done += 1;
    if (!this.next) this.finish();
  }

  skip(): void {
    if (this.next && !this.placing) this.forward();
  }

  back(): void {
    this.done -= 1;
    const id = this.next?.id;
    if (id) {
      const { [id]: _, ...rest } = this.joints;
      this.joints = rest;
    }
  }

  finish(): void {
    const { joints } = this;
    this.cancel();
    if (Object.keys(joints).length) this.board.create("keypoints", { points: joints });
  }

  cancel(): void {
    this.joints = {};
    this.done = 0;
    this.placing = null;
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { joints, board, skeleton } = this;
    const at = (id: string): Point | null => {
      const joint = joints[id];
      return joint ? [joint[0], joint[1]] : null;
    };
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    ctx.strokeStyle = board.classFor("keypoints")?.color ?? INK;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const [a, b] of skeleton?.edges ?? []) {
      const [from, to] = [at(a), at(b)];
      if (!from || !to) continue;
      ctx.moveTo(...toScreen(view, from));
      ctx.lineTo(...toScreen(view, to));
    }
    ctx.stroke();
    for (const [x, y] of Object.values(joints))
      drawHandle(ctx, view, size.ratio, [x, y], { round: true });
  }
}
