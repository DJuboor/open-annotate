/** The whole recording in one strip: what is labeled, where, and which part is in view. */
import { cssColor } from "@/lib/theme";
import type { Lane } from "./layout";
import type { Plot } from "./plot";
import { isFine, Trace, visible } from "./trace";

const LINES = 3; // of channels in it at most
const STRIP = 6; // pixels at the lower edge for the labels

export function mountOverview(host: HTMLElement, plot: Plot): () => void {
  const canvas = document.createElement("canvas");
  canvas.ariaHidden = "true";
  canvas.style.cssText = "display:block;height:100%;width:100%";
  const frame = document.createElement("div");
  frame.style.cssText =
    "position:absolute;top:0;bottom:0;left:0;border:1.5px solid var(--ink-4);border-radius:8px;background:var(--hover);pointer-events:none";
  const head = document.createElement("div");
  head.style.cssText =
    "position:absolute;top:0;bottom:0;left:0;width:1.5px;background:var(--accent);pointer-events:none";
  host.append(canvas, frame, head);
  let width = 0;
  let drawn: unknown[] = [];

  const paint = () => {
    const { main: copy, duration, segments } = plot;
    if (!width || !copy || !plot.width) return;
    const scale = width / duration;
    frame.style.transform = `translateX(${plot.view.from * scale}px)`;
    frame.style.width = `${Math.max(6, Math.min(duration, plot.span) * scale)}px`;
    head.style.transform = `translateX(${plot.now * scale}px)`;
    const { hidden } = plot.session.state;
    const { found, lanes } = plot.state;
    const { theme } = document.documentElement.dataset;
    const state = [width, segments, hidden, theme, found, lanes, copy];
    if (state.every((s, i) => s === drawn[i])) return;
    drawn = state;
    const ratio = window.devicePixelRatio || 1;
    const height = host.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d")!;
    ctx.scale(ratio, ratio);
    const colors = new Map(plot.classes.map((c) => [c.id, c.color]));
    for (const { start, end, label } of segments) {
      if (hidden.has(label.class_id)) continue;
      ctx.fillStyle = colors.get(label.class_id) ?? cssColor("ink-4");
      const [from, long] = [start * scale, Math.max(1, (end - start) * scale)];
      ctx.globalAlpha = 0.85;
      ctx.fillRect(from, height - STRIP, long, STRIP);
      if (long < 2) continue;
      ctx.globalAlpha = 0.16;
      ctx.fillRect(from, 0, long, height - STRIP);
    }
    if (found) {
      ctx.fillStyle = colors.get(found.classId) ?? cssColor("ink-4");
      ctx.globalAlpha = 0.4;
      for (const { range } of plot.proposed) {
        const long = Math.max(1, (range.end - range.start) * scale);
        ctx.fillRect(range.start * scale, height - STRIP, long, STRIP);
      }
    }
    ctx.globalAlpha = 0.75;
    ctx.fillStyle = ctx.strokeStyle = cssColor("ink-3");
    const all = { from: 0, scale };
    const some = chosen(lanes);
    some.forEach((channel, n) => {
      const { clock: c, typical, offset } = copy.channels[channel]!;
      const clock = copy.clocks[c]!;
      // All of a night has to be filtered for this, which the plot does when there is time.
      const seen = visible(copy, clock, all, width, ratio, copy !== plot.source);
      if (!seen || !isFine(clock, seen)) drawn = []; // again, when more is here
      if (!seen) return;
      const trace = new Trace();
      trace.read(clock, clock.members.indexOf(channel), seen, all, width, ratio);
      const more = (typical[1] - typical[0]) * 0.15 || 1;
      const box = { low: typical[0] - offset - more, high: typical[1] - offset + more };
      const tall = (height - STRIP - 4) / some.length;
      trace.draw(ctx, box, 2 + n * tall, tall, 1);
    });
  };

  const go = (event: PointerEvent) => {
    if (!event.buttons) return;
    const share = (event.clientX - host.getBoundingClientRect().left) / width;
    plot.show(share * plot.duration - plot.span / 2, plot.view.scale);
  };
  const size = new ResizeObserver(() => {
    width = host.clientWidth;
    plot.wake();
  });
  size.observe(host);
  const down = (event: PointerEvent) => {
    host.setPointerCapture(event.pointerId);
    go(event);
  };
  const double = (event: MouseEvent) =>
    plot.seek(((event.clientX - host.getBoundingClientRect().left) / width) * plot.duration);
  host.addEventListener("pointerdown", down);
  host.addEventListener("pointermove", go);
  host.addEventListener("dblclick", double);
  const forget = plot.onFrame(paint);
  return () => {
    forget();
    size.disconnect();
    host.removeEventListener("pointerdown", down);
    host.removeEventListener("pointermove", go);
    host.removeEventListener("dblclick", double);
    host.replaceChildren();
  };
}

/** One channel of each of the first lanes. */
const chosen = (lanes: Lane[]): number[] => lanes.slice(0, LINES).map((l) => l.channels[0]!);
