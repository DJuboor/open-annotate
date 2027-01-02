/** Mouse and fingers on the scan: looking around, selecting, drawing boxes and pulling at them. */
import { say } from "../say";
import { type Cloud, pointUnder } from "./cloud";
import { add, type Box, moved, turned, type Vec } from "./cuboid";
import type { Lens, Pane, Seen, Side } from "./eye";
import { groundNear } from "./fit";
import { dragged, type Handle, handlesOf } from "./handles";
import type { Mark, Viewer } from "./viewer";

/** Something that goes on while a button is down. */
interface Drag {
  move(to: Seen, event: PointerEvent): void;
  /** The button went up. `clicked` when the pointer hardly moved. */
  end(at: Seen, event: PointerEvent, clicked: boolean): void;
  cancel?(): void;
}

const STILL = 4; // pixels; less than this is a click
const GRAB = 8;
const REACH = 7; // pixels between the pointer and a point that it means
const GAP = 0.08; // how far lines of a scan are apart in a picture, as a part of half its width
/** The same for a finger, which is less exact and covers what it means. */
const FINGER = { still: 9, grab: 26, reach: 14 };
const UP: Vec = [0, 0, 1];

export class Gestures {
  /** The handle under the pointer, to draw it larger. */
  handle: { pane: Side | "main"; index: number } | null = null;
  private drag: Drag | null = null;
  private from: Seen = [0, 0];
  private far = false;
  private at: Seen | null = null;
  private space = false;
  private readonly fingers = new Map<number, Seen>();
  /** Two fingers move the view, and what is left of them does nothing until all are up. */
  private two: { pane: Side | "main"; at: Seen; apart: number; angle: number } | null = null;

  constructor(
    private readonly viewer: Viewer,
    signal: AbortSignal,
  ) {
    const { host } = viewer;
    const on = { signal };
    host.addEventListener("pointerdown", this.down, on);
    host.addEventListener("pointermove", this.move, on);
    host.addEventListener("pointerup", this.up, on);
    host.addEventListener(
      "pointercancel",
      (e) => {
        this.lift(e);
        this.cancel();
      },
      on,
    );
    host.addEventListener("pointerleave", this.leave, on);
    host.addEventListener("wheel", this.wheel, { passive: false, ...on });
    host.addEventListener("contextmenu", (e) => e.preventDefault(), on);
    window.addEventListener("keydown", this.key, on);
    window.addEventListener("keyup", this.key, on);
    window.addEventListener("blur", () => this.hold(false), on);
  }

  private hold(space: boolean): void {
    this.space = space;
    this.showCursor();
  }

  private readonly key = (event: KeyboardEvent): void => {
    if (event.key !== " " || this.viewer.player) return; // there it plays
    const typing =
      event.target instanceof Element && event.target.closest("input, textarea, button");
    if (typing && event.type === "keydown") return;
    event.preventDefault();
    this.hold(event.type === "keydown");
  };

  private place(event: MouseEvent): Seen {
    const { x, y } = this.viewer.host.getBoundingClientRect();
    return [event.clientX - x, event.clientY - y];
  }

  /** The scan point under a pixel of the large view, or of the picture, where things are smaller. */
  private pointAt([x, y]: Seen, lens = this.viewer.stage.main): Vec | null {
    const { cloud, state } = this.viewer;
    const { width, height } = lens.rect;
    const { isPicture } = lens;
    const pixels = (state.touch ? FINGER.reach : REACH) * (isPicture ? 1 : 2);
    const reach = [pixels / width, pixels / height] as const;
    // The lines of a scan leave wide gaps in a picture, and dark things leave more of them.
    const wider = isPicture ? Math.max(1, (GAP * width) / pixels) : 1;
    const find = (cloud: Cloud, lens: Lens) =>
      pointUnder(cloud, lens.project.elements, lens.unit(x, y), reach, wider, lens.seen);
    // Of the whole drive a picture shows what its own scan saw, and nothing behind that.
    return isPicture ? this.viewer.inScan(lens, find) : find(cloud, lens);
  }

  /** Where the ground is under a pixel of the large view, or under the pointer. */
  ground(at = this.at): Vec | null {
    const { viewer } = this;
    if (!at || viewer.stage.paneAt(...at) !== "main") return null;
    const { cloud } = viewer;
    const { main } = viewer.stage;
    let height = viewer.floor;
    let place: Vec | null = null;
    for (let i = 0; i < 3; i++) {
      place = main.onPlane(...at, [0, 0, height], UP);
      if (!place) return null;
      const [x, y] = place;
      const outside = x < cloud.min[0] || x > cloud.max[0] || y < cloud.min[1] || y > cloud.max[1];
      if (outside) break;
      height = groundNear(cloud, x, y)(x, y);
    }
    return place && [place[0], place[1], height];
  }

  // --- Events ----------------------------------------------------------------------------------

  private readonly down = (event: PointerEvent): void => {
    if ((event.target as Element).closest("button")) return; // on a picture
    const { viewer } = this;
    const at = this.place(event);
    const pane = viewer.stage.paneAt(...at);
    const isTouch = event.pointerType === "touch";
    viewer.onTouch(isTouch);
    if (isTouch) {
      if (event.isPrimary) {
        this.fingers.clear();
        this.two = null;
      }
      this.fingers.set(event.pointerId, at);
      if (this.fingers.size > 1) return this.join();
    }
    if (!pane || this.drag) return;
    viewer.stage.land();
    viewer.host.setPointerCapture(event.pointerId);
    [this.from, this.at, this.far] = [at, at, false];
    this.drag = this.begin(pane, at, event);
    this.showCursor();
  };

  /** A second finger came down: whatever the first one began was not meant. */
  private join(): void {
    if (this.fingers.size > 2) return;
    // A box of which only the width is missing waits until the view is right.
    const { sketch } = this.viewer;
    this.cancel();
    if (sketch?.width != null) this.viewer.sketch = sketch;
    const now = this.spread();
    const pane = this.viewer.stage.paneAt(...now.at) ?? "main";
    this.two = { pane: pane === "camera" ? "main" : pane, ...now };
  }

  private spread() {
    const [a, b] = [...this.fingers.values()] as [Seen, Seen];
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    return {
      at: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as const,
      apart: Math.max(20, Math.hypot(dx, dy)),
      angle: (Math.atan2(dy, dx) * 180) / Math.PI,
    };
  }

  /** Two fingers move, zoom and turn the view at once. */
  private together(): void {
    const { two, viewer } = this;
    if (!two) return;
    const now = this.spread();
    const by = two.apart / now.apart;
    if (two.pane !== "main") viewer.stage.zoomSide(two.pane, by);
    else {
      const { eye, main } = viewer.stage;
      const anchor = main.onPlane(...two.at, [0, 0, viewer.floor], UP);
      eye.pan(now.at[0] - two.at[0], now.at[1] - two.at[1], main.rect, anchor);
      eye.zoom(by, eye.look.target);
      if (!eye.flat) eye.around(turned(now.angle - two.angle));
      viewer.stage.moved();
    }
    this.two = { pane: two.pane, ...now };
  }

  /** Returns whether the finger belonged to a movement of the view. */
  private lift(event: PointerEvent): boolean {
    this.fingers.delete(event.pointerId);
    const moved = this.two !== null;
    if (!this.fingers.size) this.two = null;
    return moved;
  }

  private begin(pane: Pane, at: Seen, event: PointerEvent): Drag | null {
    const { viewer } = this;
    const { readOnly, linking } = viewer.session.state;
    const { tool, flat } = viewer.state;
    const draws = tool === "box" && !readOnly && !linking && !event.metaKey && !event.ctrlKey;
    if (pane === "camera") {
      const { photo } = viewer;
      const end: Drag["end"] = (to, e, clicked) => {
        if (!clicked || !photo) return;
        if (draws && photo.now) this.fitIn(photo.lens, to, e);
        else this.click(to, e, photo.lens);
        if (e.pointerType !== "touch") viewer.hold(photo.part);
      };
      return { move: () => {}, end };
    }
    if (event.button === 1 || this.space || (event.button === 2 && event.shiftKey))
      return pane === "main" ? this.pan(at) : null;
    if (event.button === 2) return pane !== "main" ? null : flat ? this.pan(at) : this.orbit();
    if (event.button !== 0) return null;
    const lens = pane === "main" ? viewer.stage.main : viewer.stage.sides[pane];
    const { current } = viewer;
    if (lens && current && !readOnly && !viewer.sketch) {
      const grabbed = this.handleAt(pane, at);
      const inside = viewer.under(lens, ...at).some((m) => m.id === current.id);
      // The middle of a small box moves it, however close the handles are.
      const middle = viewer.state.touch && inside && this.isMiddle(lens, current.box, at);
      if (grabbed && !middle) return this.pull(grabbed.side, lens, current, grabbed.handle);
      if (pane !== "main") return inside ? this.slide(lens, current) : null;
      if (inside && tool === "select" && !linking && !event.shiftKey) return this.shift(at);
    }
    if (pane !== "main") return null;
    if (draws) return this.draw(at);
    const look = flat ? this.pan(at) : this.orbit();
    return { ...look, end: (to, e, clicked) => clicked && this.click(to, e) };
  }

  private readonly move = (event: PointerEvent): void => {
    const to = this.place(event);
    this.at = to;
    const isTouch = event.pointerType === "touch";
    if (this.fingers.has(event.pointerId)) {
      this.fingers.set(event.pointerId, to);
      if (this.two) return void (this.fingers.size === 2 && this.together());
    }
    if (this.drag) {
      const still = isTouch ? FINGER.still : STILL;
      this.far ||= Math.hypot(to[0] - this.from[0], to[1] - this.from[1]) > still;
      if (this.far) this.drag.move(to, event);
      return;
    }
    if (isTouch) return;
    const { viewer } = this;
    const pane = viewer.stage.paneAt(...to);
    if (viewer.sketch) return this.widen(to);
    const { photo } = viewer;
    if (pane !== "camera") viewer.hold(null);
    const grabbed = pane && pane !== "camera" ? this.handleAt(pane, to) : null;
    const before = this.handle;
    this.handle = grabbed ? { pane: pane as Side, index: grabbed.index } : null;
    if (before?.index !== this.handle?.index) viewer.stage.redraw("overlay");
    const lens =
      pane === "main"
        ? viewer.stage.main
        : pane === "camera"
          ? photo?.lens
          : pane && viewer.stage.sides[pane];
    const over = lens && !grabbed ? viewer.under(lens, ...to)[0] : null;
    viewer.session.hover(over?.id ?? null);
    const linked = photo && lens && (pane === "main" || (pane === "camera" && photo.now));
    viewer.point(linked ? this.pointAt(to, lens) : null, pane ?? "main");
    this.showCursor();
  };

  private readonly up = (event: PointerEvent): void => {
    if (event.pointerType === "touch" && this.lift(event)) return;
    const { drag } = this;
    this.drag = null;
    drag?.end(this.place(event), event, !this.far);
    if (event.pointerType === "touch") this.at = null;
    this.showCursor();
  };

  private readonly leave = (event: PointerEvent): void => {
    if (this.drag) return;
    const { viewer } = this;
    [this.at, this.handle] = [null, null];
    viewer.session.hover(null);
    viewer.point(null, "main");
    if (event.pointerType !== "touch") viewer.hold(null);
    viewer.stage.redraw("overlay");
  };

  private readonly wheel = (event: WheelEvent): void => {
    event.preventDefault();
    const { viewer } = this;
    const at = this.place(event);
    const pane = viewer.stage.paneAt(...at);
    if (!pane || pane === "camera") return;
    viewer.stage.land();
    // Pinching on a trackpad arrives as small steps with Ctrl.
    const lines = event.deltaMode === 1 ? 20 : 1;
    const by = Math.exp(
      Math.max(-60, Math.min(60, event.deltaY * lines)) * (event.ctrlKey ? 0.012 : 0.004),
    );
    if (pane !== "main") return viewer.stage.zoomSide(pane, by);
    const { eye, main } = viewer.stage;
    const { target, distance } = eye.look;
    const ground = main.onPlane(...at, [0, 0, viewer.floor], UP);
    const { from, direction } = main.ray(...at);
    const near = ground && Math.hypot(...add(ground, target, -1)) < distance * 4;
    eye.zoom(by, near ? ground : eye.flat ? target : add(from, direction, distance));
    viewer.stage.moved();
  };

  private showCursor(): void {
    const { viewer } = this;
    const { tool } = viewer.state;
    const { hovered, selected, readOnly } = viewer.session.state;
    const pane = this.at && viewer.stage.paneAt(...this.at);
    const movable = !!hovered && !readOnly && [...selected].at(-1) === hovered;
    let cursor = "default";
    if (this.space) cursor = this.drag ? "grabbing" : "grab";
    else if (this.handle) cursor = "grab";
    else if (movable && (tool === "select" || pane !== "main")) cursor = "move";
    else if (tool === "box" && (pane === "main" || pane === "camera")) cursor = "crosshair";
    else if (hovered && (pane === "main" || pane === "camera")) cursor = "pointer";
    viewer.host.style.cursor = cursor;
  }

  private handleAt(pane: Side | "main", at: Seen) {
    const { viewer } = this;
    const { current } = viewer;
    const lens = pane === "main" ? viewer.stage.main : viewer.stage.sides[pane];
    if (!lens || !current || !viewer.canPull(pane)) return null;
    const side = pane === "main" ? "top" : pane;
    let best: { side: Side; handle: Handle; index: number } | null = null;
    let least = viewer.state.touch ? FINGER.grab : GRAB;
    for (const [index, handle] of handlesOf(side, current.box, lens).entries()) {
      const off = Math.hypot(handle.at[0] - at[0], handle.at[1] - at[1]);
      if (off < least) [least, best] = [off, { side, handle, index }];
    }
    return best;
  }

  private isMiddle(lens: Lens, box: Box, at: Seen): boolean {
    const middle = lens.toScreen(box.center);
    return !!middle && Math.hypot(middle[0] - at[0], middle[1] - at[1]) < 14;
  }

  /** Gives up what is going on. Returns whether there was something. */
  cancel(): boolean {
    const { drag, viewer } = this;
    this.drag = null;
    const busy = !!viewer.sketch || (!!drag?.cancel && this.far);
    drag?.cancel?.();
    viewer.sketch = null;
    viewer.frozen = null;
    if (busy) {
      viewer.preview(new Map());
      viewer.tell();
    }
    return busy;
  }

  // --- Looking around --------------------------------------------------------------------------

  private orbit(): Drag {
    let last = this.from;
    return {
      move: (to) => {
        this.viewer.stage.eye.turn(to[0] - last[0], to[1] - last[1]);
        last = to;
        this.viewer.stage.moved();
      },
      end: () => {},
    };
  }

  private pan(at: Seen): Drag {
    const { viewer } = this;
    const anchor = viewer.stage.main.onPlane(...at, [0, 0, viewer.floor], UP);
    let last = at;
    return {
      move: (to) => {
        viewer.stage.eye.pan(to[0] - last[0], to[1] - last[1], viewer.stage.main.rect, anchor);
        last = to;
        viewer.stage.moved();
      },
      end: () => {},
    };
  }

  /** Selects the box there. Clicking a selected one again reaches the one behind it. */
  private click(at: Seen, event: PointerEvent, lens = this.viewer.stage.main): void {
    const { viewer } = this;
    const { session } = viewer;
    const hits = viewer.under(lens, ...at).map((m) => m.id);
    const more = event.shiftKey || event.metaKey || event.ctrlKey;
    const { selected } = session.state;
    const behind = hits[(hits.findIndex((id) => selected.has(id)) + 1) % (hits.length || 1)];
    const id = more || session.state.linking ? hits[0] : behind;
    if (id) session.select([id], more ? "toggle" : "replace");
    else if (!more) session.select([]);
  }

  // --- Changing boxes --------------------------------------------------------------------------

  /** Shows a change while it goes on, and keeps it at the end. */
  private change(edit: (to: Seen, event: PointerEvent) => Map<string, Box>): Drag {
    const { viewer } = this;
    viewer.frozen = viewer.current?.box ?? null;
    return {
      move: (to, event) => viewer.preview(edit(to, event)),
      end: (to, event, clicked) => {
        viewer.frozen = null;
        if (clicked) viewer.stage.redraw();
        else viewer.apply(edit(to, event));
      },
      cancel: () => viewer.preview(new Map()),
    };
  }

  private pull(side: Side, lens: Lens, { id, box }: Mark, handle: Handle): Drag {
    return this.change(
      (to, event) =>
        new Map([[id, dragged(side, box, handle, lens, this.from, to, event.shiftKey)]]),
    );
  }

  /** Moves the box in a side view. */
  private slide(lens: Lens, { id, box }: Mark): Drag {
    const from = lens.ray(...this.from).from;
    return this.change((to) => new Map([[id, moved(box, add(lens.ray(...to).from, from, -1))]]));
  }

  /** Moves the selected boxes over the ground in the large view. */
  private shift(at: Seen): Drag {
    const { viewer } = this;
    const lens = viewer.stage.main;
    const boxes = viewer.selected.map((m) => [m.id, m.box] as const);
    const plane = viewer.current!.box.center;
    const from = lens.onPlane(...at, plane, UP);
    const drag = this.change((to) => {
      const now = lens.onPlane(...to, plane, UP);
      if (!now || !from) return new Map(boxes);
      return new Map(boxes.map(([id, box]) => [id, moved(box, add(now, from, -1))]));
    });
    return {
      ...drag,
      end: (to, event, clicked) => {
        drag.end(to, event, clicked);
        if (clicked) this.click(to, event);
      },
    };
  }

  // --- Drawing boxes ---------------------------------------------------------------------------

  /** Fits a box to what was clicked in a picture, unless it has one. */
  private fitIn(lens: Lens, at: Seen, event: PointerEvent): void {
    const { viewer } = this;
    const point = this.pointAt(at, lens);
    // Boxes that begin behind the object are not the ones that were meant.
    const far = point ? Math.hypot(...add(point, lens.ray(...at).from, -1)) + 0.5 : Infinity;
    if (viewer.under(lens, ...at, far).length) this.click(at, event, lens);
    else if (point) viewer.createAt(point, null);
    else say(viewer.session, "No points here");
  }

  private draw(at: Seen): Drag {
    const { viewer } = this;
    if (viewer.sketch) return { move: (to) => this.widen(to), end: (to) => this.finish(to) };
    const from = this.ground(at);
    return {
      move: (to) => {
        const now = viewer.stage.main.onPlane(...to, from ?? [0, 0, viewer.floor], UP);
        if (!from || !now) return;
        viewer.sketch = { from, to: now, width: null };
        viewer.tell();
        viewer.stage.redraw("overlay");
      },
      end: (to, event, clicked) => {
        if (clicked) {
          // Nobody wants a second box around the same thing.
          const known = viewer.under(viewer.stage.main, ...at)[0];
          if (known) this.click(to, event);
          else viewer.createAt(this.pointAt(at), from);
        } else if (viewer.sketch) {
          viewer.sketch = { ...viewer.sketch, width: 0 };
          viewer.tell();
        }
      },
      cancel: () => {
        viewer.sketch = null;
      },
    };
  }

  /** The width follows the pointer after the length was drawn. */
  private widen(to: Seen): void {
    const { viewer } = this;
    const { sketch } = viewer;
    if (sketch?.width == null) return;
    const { from, to: front } = sketch;
    const now = viewer.stage.main.onPlane(...to, from, UP);
    if (!now) return;
    const [dx, dy] = [front[0] - from[0], front[1] - from[1]];
    const width = (dx * (now[1] - from[1]) - dy * (now[0] - from[0])) / Math.hypot(dx, dy);
    viewer.sketch = { ...sketch, width };
    viewer.stage.redraw("overlay");
  }

  private finish(to: Seen): void {
    const { viewer } = this;
    this.widen(to);
    const { sketch } = viewer;
    if (!sketch || Math.abs(sketch.width ?? 0) < 0.1) return;
    viewer.sketch = null;
    viewer.createFrom(sketch);
    viewer.tell();
  }
}
