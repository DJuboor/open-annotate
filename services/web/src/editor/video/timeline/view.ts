/** The timeline as people use it: scrolling, zooming, and everything that can be dragged. */
import { markable } from "@/lib/labels";
import { numbersOf } from "../../context";
import type { EditorSession, EditorState } from "../../session";
import type { Label } from "../../types";
import { addMoment, asTrack, type Moment, type TrackLabel } from "../acts";
import type { Playback, PlayerState } from "../player";
import { endAt, endFrame, isDrawn, moveKeyframe, msOf, roomOf, startFrame } from "../tracks";
import { type Colors, headOf, paint, readColors } from "./paint";
import { CLOSEST, END, NAMES, ROW, type Row, rowsOf, START } from "./rows";

export type Hit =
  | { type: "ruler" | "nothing" }
  | { type: "name"; label: TrackLabel | null }
  | { type: "track"; label: TrackLabel }
  | { type: "keyframe"; label: TrackLabel; index: number }
  | { type: "end"; label: TrackLabel }
  | { type: "moment"; label: Moment }
  | { type: "edge"; label: Moment; side: "start_ms" | "end_ms" }
  | { type: "lane"; classId: string };

const REACH = 6; // pixels around a keyframe or an edge
const FINGER = 16; // the same for a finger
const STRAY = 8; // pixels after which a finger is moving something, and in which direction
const SNAP = 7; // pixels to the frame on screen that an edge is drawn to
const WIDEST = 16_000_000; // browsers cannot scroll much further

/** What the page around the timeline has to know. */
export interface Look {
  /** How high it is with all its rows. */
  height: number;
  /** How much of the video is in sight. "always": it cannot be shown any larger. */
  shown: "always" | "all" | "part";
}

export class TimelineView {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly sizer: HTMLElement;
  private readonly stop: (() => void)[] = [];
  private colors: Colors = readColors();
  private rows: Row[] = [];
  private peaks: Int8Array | null = null;
  private scale = 1;
  /** Nobody zoomed yet, so the whole video stays in sight. */
  private fitted = true;
  private request = 0;
  private hit: Hit = { type: "nothing" };
  private drag: { hit: Hit; x: number; frame: number; moved: boolean } | null = null;
  /** The label that is being dragged, as it would be when let go. */
  private draft: Label | null = null;
  private readonly fingers = new Map<number, { x: number; y: number }>();
  /** The first finger, until it is clear what it wants. */
  private waiting: PointerEvent | null = null;
  /** What two fingers, or one that scrolls, started from. */
  private moving: { x: number; y: number; apart: number } | null = null;
  /** A new moment being dragged out. */
  private fresh: { class_id: string; from: number; to: number } | null = null;

  constructor(
    private readonly scroller: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly session: EditorSession,
    private readonly player: Playback,
    private readonly tell: (look: Look) => void = () => {},
  ) {
    this.ctx = canvas.getContext("2d")!;
    this.sizer = canvas.parentElement!;
    const sizes = new ResizeObserver(this.measure);
    sizes.observe(scroller);
    const theme = new MutationObserver(() => {
      this.colors = readColors();
      this.redraw();
    });
    theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    const events = new AbortController();
    const on = { signal: events.signal };
    scroller.addEventListener("scroll", this.redraw, { passive: true, ...on });
    scroller.addEventListener("wheel", this.wheel, { passive: false, ...on });
    canvas.addEventListener("pointerdown", this.down, on);
    canvas.addEventListener("pointermove", this.move, on);
    canvas.addEventListener("pointerup", this.up, on);
    canvas.addEventListener(
      "pointercancel",
      () => {
        this.fingers.clear();
        this.moving = null;
        this.cancel();
      },
      on,
    );
    canvas.addEventListener(
      "pointerleave",
      () => !this.drag && this.point({ type: "nothing" }),
      on,
    );
    this.stop.push(
      session.store.subscribe(this.follow),
      player.store.subscribe(this.followPlayer),
      () => sizes.disconnect(),
      () => theme.disconnect(),
      () => events.abort(),
      () => cancelAnimationFrame(this.request),
    );
    this.rebuild();
    this.measure();
  }

  destroy(): void {
    for (const stop of this.stop) stop();
  }

  setPeaks(peaks: Int8Array | null): void {
    this.peaks = peaks;
    this.resize();
  }

  // --- What is shown -------------------------------------------------------------------------

  private readonly follow = (state: EditorState, before: EditorState): void => {
    if (
      state.labels !== before.labels ||
      state.comparing !== before.comparing ||
      state.activeClass !== before.activeClass
    )
      this.rebuild();
    if (state.selected !== before.selected && state.selected.size) this.revealSelected();
    this.redraw();
  };

  private readonly followPlayer = (state: PlayerState, before: PlayerState): void => {
    if (state.frame !== before.frame) this.reveal(state.frame, state.playing);
    this.redraw();
  };

  private rebuild(): void {
    const { state } = this.session;
    const { draft } = this;
    const labels = draft ? new Map(state.labels).set(draft.id, draft) : state.labels;
    this.rows = rowsOf(
      { ...state, labels },
      numbersOf(labels),
      (id) => this.session.nameOf(id),
      this.player.fps,
    );
    this.resize();
  }

  private readonly measure = (): void => {
    const { clientWidth: width, clientHeight: height } = this.scroller;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    if (this.fitted || this.scale < this.least) this.scale = this.least;
    this.resize();
    this.draw();
  };

  /** Pixels per frame at which the whole video fits. */
  private get least(): number {
    return (this.scroller.clientWidth - START - END) / this.player.count;
  }

  private get most(): number {
    return Math.max(this.least, Math.min(CLOSEST, WIDEST / this.player.count));
  }

  private resize(): void {
    const width =
      this.scale > this.least * 1.0001 ? START + this.player.count * this.scale + END : 0;
    this.sizer.style.width = width ? `${width}px` : "100%";
    const { length } = this.rows;
    // Without any, one empty row says that there will be some.
    const isEmpty = !length && markable(this.session.state.workspace.label_schema).length > 0;
    const height = headOf(this.peaks) + (isEmpty ? 1 : length) * ROW + 4;
    this.sizer.style.height = `${height}px`;
    const bar = this.scroller.offsetHeight - this.scroller.clientHeight;
    const isFixed = this.most <= this.least * 1.0001;
    this.tell({ height: height + bar, shown: isFixed ? "always" : width ? "part" : "all" });
    this.redraw();
  }

  readonly redraw = (): void => {
    if (!this.request) this.request = requestAnimationFrame(this.draw);
  };

  private readonly draw = (): void => {
    cancelAnimationFrame(this.request);
    this.request = 0;
    const { scroller, session, player, hit, fresh } = this;
    const { frame, moment } = player.state;
    paint(this.ctx, {
      width: scroller.clientWidth,
      height: scroller.clientHeight,
      ratio: window.devicePixelRatio || 1,
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
      scale: this.scale,
      fps: player.fps,
      count: player.count,
      frame,
      rows: this.rows,
      peaks: this.peaks,
      state: session.state,
      hot:
        hit.type === "keyframe"
          ? { id: hit.label.id, frame: this.keyframeOf(hit) }
          : hit.type === "end" || hit.type === "edge"
            ? { id: hit.label.id, frame: hit.type === "edge" && hit.side === "start_ms" ? 0 : -1 }
            : null,
      moment: fresh ?? (moment && { class_id: moment.class_id, from: moment.frame, to: frame }),
      colors: this.colors,
    });
  };

  private keyframeOf({ label, index }: Extract<Hit, { type: "keyframe" }>): number {
    const now = asTrack(this.draft?.id === label.id ? this.draft : label);
    return now?.data.keyframes[index]?.frame ?? -1;
  }

  // --- Scrolling and zooming -------------------------------------------------------------------

  /** Brings a frame into sight. While playing, the next part of the video appears at once. */
  private reveal(frame: number, playing: boolean): void {
    const { scroller, scale } = this;
    const room = scroller.clientWidth - START;
    const at = (frame + 0.5) * scale - scroller.scrollLeft;
    if (at >= 0 && at <= room) return;
    const share = playing ? 0.05 : at < 0 ? 0.2 : 0.8;
    scroller.scrollLeft = (frame + 0.5) * scale - room * share;
  }

  private revealSelected(): void {
    const { selected } = this.session.state;
    const last = [...selected].at(-1);
    const index = this.rows.findIndex((row) =>
      row.type === "track" ? row.label.id === last : row.moments.some((m) => m.id === last),
    );
    if (index < 0 || this.drag) return;
    const { scroller } = this;
    const room = scroller.clientHeight - headOf(this.peaks);
    const top = index * ROW;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + ROW > scroller.scrollTop + room) scroller.scrollTop = top + ROW - room;
  }

  /** Zooms around a point of the timeline, or around the frame on screen. */
  zoom(factor: number, x?: number): void {
    const { scroller } = this;
    const playhead = START + (this.player.state.frame + 0.5) * this.scale - scroller.scrollLeft;
    const inSight = playhead >= NAMES && playhead <= scroller.clientWidth;
    const at = Math.max(START, x ?? (inSight ? playhead : scroller.clientWidth / 2));
    const frame = (at - START + scroller.scrollLeft) / this.scale;
    this.scale = Math.max(this.least, Math.min(this.most, this.scale * factor));
    this.fitted = this.scale <= this.least;
    this.resize();
    scroller.scrollLeft = frame * this.scale - (at - START);
  }

  fit(): void {
    this.zoom(0);
  }

  private readonly wheel = (event: WheelEvent): void => {
    if (!event.ctrlKey && !event.metaKey) return; // the browser scrolls
    event.preventDefault();
    const pixels = Math.max(-60, Math.min(60, event.deltaY * (event.deltaMode === 1 ? 33 : 1)));
    this.zoom(Math.exp(-pixels * 0.012), this.at(event)[0]);
  };

  // --- What is under the pointer -----------------------------------------------------------------

  private at(event: MouseEvent): [number, number] {
    const box = this.canvas.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  }

  private frameAt(x: number): number {
    const frame = Math.floor((x - START + this.scroller.scrollLeft) / this.scale);
    return Math.max(0, Math.min(this.player.count - 1, frame));
  }

  private x(frame: number): number {
    return START + frame * this.scale - this.scroller.scrollLeft;
  }

  hitAt(event: MouseEvent): Hit {
    const [x, y] = this.at(event);
    const isTouch = event instanceof PointerEvent && event.pointerType === "touch";
    const reach = isTouch ? FINGER : REACH;
    const { fps } = this.player;
    const head = headOf(this.peaks);
    if (y < head) return { type: x < NAMES ? "nothing" : "ruler" };
    const row = this.rows[Math.floor((y - head + this.scroller.scrollTop) / ROW)];
    if (!row) return { type: x < NAMES ? "nothing" : "ruler" };
    if (row.type === "track") {
      const { label } = row;
      if (x < NAMES) return { type: "name", label: row.number === null ? null : label };
      if (row.number === null) return { type: "ruler" };
      const { keyframes, end_frame: end } = label.data;
      let best = -1;
      let least = reach;
      // From the last to the first, because the last one that is close enough is on top.
      for (let i = keyframes.length - 1; i >= 0; i--) {
        const away = this.x(keyframes[i]!.frame + 0.5) - x;
        if (Math.abs(away) < least && isDrawn(keyframes[i]!)) [least, best] = [Math.abs(away), i];
        if (away < -reach) break;
      }
      const toEnd = end == null ? Infinity : x - this.x(end + 1);
      // The end may lie on the last keyframe. To the right of it, people mean the end.
      if (toEnd > -reach && toEnd <= reach && (best < 0 || toEnd > -1))
        return { type: "end", label };
      return best >= 0 ? { type: "keyframe", label, index: best } : { type: "track", label };
    }
    if (x < NAMES) return { type: "name", label: null };
    if (row.ghost) return { type: "ruler" };
    for (const label of row.moments.toReversed()) {
      const left = this.x(startFrame(label.data.start_ms, fps));
      const right = this.x(endFrame(label.data.end_ms, fps) + 1);
      if (x < left - 3 || x > right + 3) continue;
      const near = Math.min(reach, Math.max(3, (right - left) / 4));
      if (x > right - near) return { type: "edge", label, side: "end_ms" };
      if (x < left + near) return { type: "edge", label, side: "start_ms" };
      return { type: "moment", label };
    }
    return { type: "lane", classId: row.owner.id };
  }

  private point(hit: Hit): void {
    this.hit = hit;
    const { readOnly } = this.session.state;
    const moves = hit.type === "keyframe" || hit.type === "end" || hit.type === "edge";
    this.canvas.style.cursor = readOnly
      ? "default"
      : moves
        ? "ew-resize"
        : hit.type === "lane"
          ? "crosshair"
          : hit.type === "name" || hit.type === "moment"
            ? "pointer"
            : "default";
    this.session.hover("label" in hit ? (hit.label?.id ?? null) : null);
    this.redraw();
  }

  // --- Dragging ------------------------------------------------------------------------------------

  private readonly down = (event: PointerEvent): void => {
    if (event.button !== 0 || this.drag) return;
    this.canvas.setPointerCapture(event.pointerId);
    if (event.pointerType !== "touch") return this.take(event);
    this.fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    this.waiting = this.fingers.size === 1 ? event : null;
    this.moving = this.fingers.size === 2 ? this.spread() : null;
  };

  private spread(): { x: number; y: number; apart: number } {
    const [a, b = a] = [...this.fingers.values()];
    return { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2, apart: Math.abs(a!.x - b!.x) };
  }

  /** Returns whether the fingers moved the timeline itself. */
  private scroll(event: PointerEvent): boolean {
    if (!this.fingers.has(event.pointerId)) return false;
    this.fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const { waiting, scroller } = this;
    if (waiting) {
      const [dx, dy] = [event.clientX - waiting.clientX, event.clientY - waiting.clientY];
      if (Math.hypot(dx, dy) < STRAY) return true;
      this.waiting = null;
      const { type } = this.hitAt(waiting);
      const still = type === "track" || type === "name" || type === "nothing";
      if (Math.abs(dy) > Math.abs(dx) || (still && !this.fitted)) this.moving = this.spread();
      else this.take(waiting);
    }
    if (!this.moving) return false;
    const now = this.spread();
    if (this.fingers.size > 1 && this.moving.apart > 20)
      this.zoom(now.apart / this.moving.apart, now.x - this.canvas.getBoundingClientRect().left);
    scroller.scrollLeft -= now.x - this.moving.x;
    scroller.scrollTop -= now.y - this.moving.y;
    this.moving = now;
    return true;
  }

  private take(event: PointerEvent): void {
    const [x] = this.at(event);
    let hit = this.hitAt(event);
    if (this.session.state.readOnly) {
      if (hit.type === "lane") hit = { type: "ruler" };
      else if (hit.type === "keyframe") hit = { type: "track", label: hit.label };
    }
    const frame = this.frameAt(x);
    this.drag = { hit, x, frame, moved: false };
    this.anchor = this.player.at + (hit.type === "edge" && hit.side === "end_ms" ? 1 : 0);
    if ("label" in hit && hit.label) {
      const several = event.shiftKey || event.metaKey || event.ctrlKey;
      this.session.select([hit.label.id], several ? "toggle" : "replace");
      if (several) {
        this.drag = null;
        return;
      }
    }
    if (hit.type === "name") {
      const track = hit.label?.data;
      // Clicking a name shows the object, wherever it is.
      const { at, count } = this.player;
      if (track && (at < track.keyframes[0]!.frame || at > (track.end_frame ?? count)))
        this.player.goto(track.keyframes[0]!.frame);
      this.drag = null;
    } else if (hit.type === "keyframe")
      this.player.goto(hit.label.data.keyframes[hit.index]!.frame);
    else if (hit.type === "end") this.player.goto(hit.label.data.end_frame!);
    else if (hit.type !== "nothing" && hit.type !== "edge") this.player.goto(frame);
  }

  /** Before the menu opens: selects the track and goes to the frame it was opened at. */
  ask(event: MouseEvent): void {
    const hit = this.hitAt(event);
    if ("label" in hit && hit.label && !this.session.state.selected.has(hit.label.id))
      this.session.select([hit.label.id]);
    if (hit.type === "keyframe") this.player.goto(this.keyframeOf(hit));
    else if (hit.type !== "name") this.player.goto(this.frameAt(this.at(event)[0]));
  }

  private readonly move = (event: PointerEvent): void => {
    if (this.scroll(event)) return;
    const { drag, player } = this;
    if (!drag) return this.point(this.hitAt(event));
    const [x] = this.at(event);
    if (!drag.moved && Math.abs(x - drag.x) < 3) return;
    drag.moved = true;
    const { hit } = drag;
    const { readOnly } = this.session.state;
    const last = player.count - 1;
    let frame = this.frameAt(x);
    if (hit.type === "nothing") return;
    if (!readOnly && hit.type === "keyframe") {
      const [low, high] = roomOf(hit.label.data, hit.index, last);
      frame = Math.max(low, Math.min(high, frame));
      const data = player.close(moveKeyframe(player.open(hit.label.data), hit.index, frame));
      this.show({ ...hit.label, data } as Label);
    } else if (!readOnly && hit.type === "end") {
      const { data } = hit.label;
      const drawn = data.keyframes.findLast(isDrawn) ?? data.keyframes[0]!;
      frame = Math.max(drawn.frame, this.frameAt(x - this.scale / 2));
      // What was followed after it goes.
      const isShorter = frame < data.keyframes.at(-1)!.frame;
      const ended = { ...data, end_frame: frame >= last ? null : frame };
      this.show({ ...hit.label, data: isShorter ? endAt(data, frame)! : ended } as Label);
    } else if (!readOnly && hit.type === "edge") {
      frame = this.dragEdge(hit, x);
    } else if (!readOnly && hit.type === "lane") {
      this.fresh = { class_id: hit.classId, from: drag.frame, to: frame };
    }
    player.goto(frame);
    this.redraw();
  };

  /** Moves the start or the end of a moment. Returns the frame to look at. */
  private dragEdge({ label, side }: Extract<Hit, { type: "edge" }>, x: number): number {
    const { fps, count } = this.player;
    const { start_ms, end_ms } = label.data;
    // An edge lies between two frames.
    let edge = Math.round((x - START + this.scroller.scrollLeft) / this.scale);
    if (Math.abs(this.x(this.anchor) - x) < SNAP) edge = this.anchor;
    edge = Math.max(0, Math.min(count, edge));
    if (side === "start_ms") edge = Math.min(edge, endFrame(end_ms, fps));
    else edge = Math.max(edge, startFrame(start_ms, fps) + 1);
    this.show({ ...label, data: { ...label.data, [side]: msOf(edge, fps) } });
    return side === "start_ms" ? edge : edge - 1;
  }
  /** The edge of the frame that was on screen before the drag. */
  private anchor = 0;

  private show(draft: Label): void {
    this.draft = draft;
    this.rebuild();
  }

  private readonly up = (event: PointerEvent): void => {
    this.fingers.delete(event.pointerId);
    this.moving = null;
    if (this.waiting) this.take(this.waiting); // a tap
    const { drag, draft, fresh, session } = this;
    this.cancel();
    if (drag?.moved && draft) session.update(draft.id, { data: draft.data });
    if (fresh) addMoment(session, this.player, fresh.class_id, fresh.from, fresh.to);
    this.point(this.hitAt(event));
  };

  private readonly cancel = (): void => {
    this.waiting = null;
    this.drag = null;
    this.draft = null;
    this.fresh = null;
    this.rebuild();
  };
}
