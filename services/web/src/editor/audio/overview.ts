/** The whole recording in one strip: what is labeled, what is not, and which part is in view. */
import { cssColor } from "@/lib/theme";
import { Outline } from "./draw";
import { type Segment, sameTimes } from "./segments";
import type { Tape } from "./tape";

export function mountOverview(host: HTMLElement, tape: Tape): () => void {
  const height = host.clientHeight;
  const canvas = document.createElement("canvas");
  canvas.ariaHidden = "true";
  canvas.style.cssText = `display:block;height:${height}px;width:100%`;
  const frame = document.createElement("div");
  frame.style.cssText =
    "position:absolute;top:0;bottom:0;left:0;border:1.5px solid var(--ink-4);border-radius:8px;background:var(--hover);pointer-events:none";
  const head = document.createElement("div");
  head.style.cssText =
    "position:absolute;top:0;bottom:0;left:0;width:1.5px;background:var(--accent);pointer-events:none";
  host.append(canvas, frame, head);
  const outline = new Outline();
  let width = 0;
  let drawn: unknown[] = [];
  let segments: Segment[] = [];

  const paint = (now: number) => {
    if (!width || !tape.duration || !tape.width) return;
    const scale = width / tape.duration;
    const { from, scale: closeness } = tape.view;
    const span = Math.min(tape.duration, tape.width / closeness);
    frame.style.transform = `translateX(${from * scale}px)`;
    frame.style.width = `${Math.max(6, span * scale)}px`;
    head.style.transform = `translateX(${now * scale}px)`;
    const { hidden } = tape.session.state;
    if (!sameTimes(segments, tape.segments)) segments = tape.segments;
    const state = [width, segments, tape.peaks, hidden, document.documentElement.dataset.theme];
    if (state.every((s, i) => s === drawn[i])) return;
    drawn = state;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d")!;
    ctx.scale(ratio, ratio);
    outline.read(tape.peaks, null, { from: 0, scale }, width, ratio);
    ctx.fillStyle = cssColor("ink-3");
    outline.fill(ctx, 0, width, height / 2, height / 2 - 3, ratio);
    const colors = new Map(tape.classes.map((c) => [c.id, c.color]));
    for (const { start, end, label } of segments) {
      if (hidden.has(label.class_id) || tape.layers.depthOf(label.class_id)) continue;
      ctx.fillStyle = colors.get(label.class_id) ?? cssColor("ink-4");
      outline.fill(ctx, start * scale, end * scale, height / 2, height / 2 - 3, ratio);
    }
  };

  const go = (event: PointerEvent) => {
    if (!event.buttons) return;
    const share = (event.clientX - host.getBoundingClientRect().left) / width;
    const { scale } = tape.view;
    tape.show(share * tape.duration - tape.width / scale / 2, scale);
  };
  const size = new ResizeObserver(() => {
    width = host.clientWidth;
    tape.wake();
  });
  size.observe(host);
  host.addEventListener("pointerdown", (event) => {
    host.setPointerCapture(event.pointerId);
    go(event);
  });
  host.addEventListener("pointermove", go);
  host.addEventListener("dblclick", (event) => {
    tape.seek(((event.clientX - host.getBoundingClientRect().left) / width) * tape.duration);
  });
  const forget = tape.onFrame(paint);
  return () => {
    forget();
    size.disconnect();
    host.replaceChildren();
  };
}
