/**
 * Turns the mouse, trackpads, fingers and pens into movement of the map, outlines and picks.
 *
 * One finger or the mouse moves the map, or draws when that is the tool. Two fingers always move
 * and zoom. Holding space, or the middle button, moves the map with every tool.
 */
import type { Camera, Point } from "./camera";

export type Tool = "move" | "draw";

/** What an outline does to what was chosen before: Shift adds to it and Alt takes away. */
export type How = "new" | "add" | "remove";

export interface GestureTarget {
  readonly camera: Camera;
  readonly tool: Tool;
  /** The outline that is being drawn, on the map. */
  outline: Point[] | null;
  redraw(): void;
  /** Something is under the pointer now, or null when it left or the map moves. */
  hover(at: Point | null): void;
  /** Returns whether there was something to pick. */
  pick(at: Point, touch: boolean): boolean;
  /** The outline is complete. */
  drawn(how: How): void;
}

/** Less than this many pixels is a click that shook. */
const SHAKE = { mouse: 4, touch: 10 };
/** The speed of a finger is measured over its last ms. */
const RECENT = 90;

export class Gestures {
  private readonly pointers = new Map<number, Point>();
  private action: "none" | "press" | "move" | "draw" | "pinch" = "none";
  private from: Point = [0, 0];
  private trail: { at: Point; time: number }[] = [];
  private space = false;
  private onButton = false;
  /** The last click was on a point, so a second one is not meant for the map. */
  private picked = false;

  constructor(
    private readonly host: HTMLElement,
    private readonly target: GestureTarget,
    signal: AbortSignal,
  ) {
    const on = { signal };
    host.addEventListener("pointerdown", this.down, on);
    host.addEventListener("pointermove", this.move, on);
    host.addEventListener("pointerup", this.up, on);
    host.addEventListener("pointercancel", this.cancelled, on);
    host.addEventListener("pointerleave", () => target.hover(null), on);
    host.addEventListener("wheel", this.wheel, { passive: false, ...on });
    host.addEventListener("dblclick", this.double, on);
    window.addEventListener("keydown", this.key, on);
    window.addEventListener("keyup", this.key, on);
    window.addEventListener("blur", () => this.hold(false), on);
    this.showCursor();
  }

  /** Forgets the outline that is being drawn. */
  cancel(): void {
    if (this.action === "draw") this.action = "none";
    this.target.outline = null;
    this.target.redraw();
  }

  showCursor(): void {
    const draws = this.target.tool === "draw" && !this.space;
    this.host.style.cursor = this.action === "move" ? "grabbing" : draws ? "crosshair" : "default";
  }

  private at(event: MouseEvent): Point {
    const box = this.host.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  }

  private readonly down = (event: PointerEvent): void => {
    if (event.button > 1) return;
    const { target } = this;
    const at = this.at(event);
    this.pointers.set(event.pointerId, at);
    // The marks on the map are buttons with clicks of their own, but the map can be dragged by them.
    this.onButton = (event.target as Element).closest("button") !== null;
    if (!this.onButton) this.host.setPointerCapture(event.pointerId);
    target.camera.stop();
    target.hover(null);
    if (this.pointers.size === 2) {
      this.action = "pinch";
      target.outline = null;
    } else if (this.pointers.size === 1) {
      const draws = target.tool === "draw" && !this.space && event.button === 0;
      this.action = draws ? "draw" : "press";
      if (draws) target.outline = [target.camera.toMap(at)];
      this.from = at;
      this.trail = [{ at, time: event.timeStamp }];
    }
    this.showCursor();
    target.redraw();
  };

  private readonly move = (event: PointerEvent): void => {
    const { target, pointers } = this;
    const { camera } = target;
    const at = this.at(event);
    const last = pointers.get(event.pointerId);
    if (!last) {
      const over = (event.target as Element).closest("button");
      if (event.pointerType !== "touch" && !over) target.hover(at);
      return;
    }
    pointers.set(event.pointerId, at);
    if (this.action === "pinch") {
      const other = [...pointers].find(([id]) => id !== event.pointerId)![1];
      const apart = (p: Point) => Math.max(20, Math.hypot(p[0] - other[0], p[1] - other[1]));
      const middle: Point = [(at[0] + other[0]) / 2, (at[1] + other[1]) / 2];
      camera.drag((at[0] - last[0]) / 2, (at[1] - last[1]) / 2);
      camera.pinch(apart(at) / apart(last), middle);
    } else if (this.action === "draw") {
      const between = event.getCoalescedEvents?.() ?? [];
      for (const e of between.length ? between : [event]) {
        const point = this.at(e);
        const before = camera.toScreen(target.outline!.at(-1)!);
        if (Math.hypot(point[0] - before[0], point[1] - before[1]) >= 2)
          target.outline!.push(camera.toMap(point));
      }
    } else if (this.action !== "none") {
      const shake = event.pointerType === "touch" ? SHAKE.touch : SHAKE.mouse;
      const start = this.action === "press";
      if (start && Math.hypot(at[0] - this.from[0], at[1] - this.from[1]) < shake) return;
      this.action = "move";
      if (start) this.host.setPointerCapture(event.pointerId);
      this.trail.push({ at, time: event.timeStamp });
      if (this.trail.length > 12) this.trail.shift();
      // The first way counts from where the finger is now, or the map would jump.
      if (!start) camera.drag(at[0] - last[0], at[1] - last[1]);
      else this.showCursor();
    }
    target.redraw();
  };

  private readonly up = (event: PointerEvent): void => {
    if (!this.pointers.delete(event.pointerId)) return;
    const { target } = this;
    const { action } = this;
    const at = this.at(event);
    if (action === "pinch") {
      // The finger that stays goes on moving the map.
      this.action = this.pointers.size === 1 ? "move" : "none";
      this.trail = [];
    } else if (!this.pointers.size) {
      this.action = "none";
      const touch = event.pointerType === "touch";
      if (action === "press" && event.button === 0 && !this.onButton)
        this.picked = target.pick(at, touch);
      else if (action === "move") target.camera.roll(...this.speed(event.timeStamp));
      else if (action === "draw" && target.outline) {
        if (target.outline.length < 5) {
          target.outline = null;
          target.pick(at, touch);
        } else target.drawn(event.altKey ? "remove" : event.shiftKey ? "add" : "new");
      }
    }
    this.showCursor();
    target.redraw();
  };

  private readonly cancelled = (event: PointerEvent): void => {
    this.pointers.delete(event.pointerId);
    this.action = "none";
    this.cancel();
    this.showCursor();
  };

  private speed(now: number): [vx: number, vy: number] {
    const recent = this.trail.filter(({ time }) => now - time < RECENT);
    const [first, last] = [recent[0], recent.at(-1)];
    if (!first || !last || last.time - first.time < 8) return [0, 0];
    const passed = now - first.time;
    return [(last.at[0] - first.at[0]) / passed, (last.at[1] - first.at[1]) / passed];
  }

  private readonly wheel = (event: WheelEvent): void => {
    event.preventDefault();
    const { target } = this;
    const { camera } = target;
    const { deltaX, deltaY, deltaMode } = event;
    const at = this.at(event);
    target.hover(null);
    // Pinching on a trackpad arrives as a wheel with Ctrl held.
    if (event.ctrlKey || event.metaKey) {
      camera.pinch(Math.exp(-Math.max(-40, Math.min(40, deltaY)) * 0.012), at);
    } else {
      const { wheelDeltaY } = event as unknown as { wheelDeltaY?: number };
      const trackpad = deltaMode === 0 && (!wheelDeltaY || wheelDeltaY === -3 * deltaY);
      const line = deltaMode === 1 ? 33 : 1;
      if (trackpad || event.shiftKey) camera.drag(-deltaX * line, -deltaY * line);
      else camera.zoom(Math.exp(-Math.max(-120, Math.min(120, deltaY * line)) * 0.0045), at);
    }
    target.redraw();
  };

  private readonly double = (event: MouseEvent): void => {
    if ((event.target as Element).closest("button") || this.target.tool === "draw") return;
    if (this.picked) return;
    this.target.camera.zoom(event.altKey ? 0.5 : 2, this.at(event));
    this.target.redraw();
  };

  private readonly key = (event: KeyboardEvent): void => {
    if (event.key !== " ") return;
    if (event.type === "keyup") return this.hold(false);
    // Only with the focus on the map, because space also presses buttons and writes text.
    if (this.target.tool !== "draw" || document.activeElement !== this.host) return;
    event.preventDefault();
    this.hold(true);
  };

  private hold(space: boolean): void {
    if (space === this.space) return;
    this.space = space;
    this.showCursor();
  }
}
