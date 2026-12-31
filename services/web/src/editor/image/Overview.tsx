/** The whole of a very large picture in a corner: where one is, and what is left to look at. */
import { ScanEye } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { confirm, IconButton, toast } from "@/ui";
import type { Board } from "../canvas/board";
import { visiblePart } from "../canvas/draw";
import type { Bounds } from "../canvas/geometry";
import type { Levels } from "../canvas/levels";
import { useEditor, useSession } from "../context";
import { useSmall } from "../Frame";
import { onGlass } from "./glass";
import { usePlace } from "./place";
import { CLOSE, Seen } from "./seen";

const SIZE = { large: 188, small: 96 }; // of its longer side
const NARROW = 640; // pixels of the canvas, such as in a preview next to a form
const MOMENT = 300; // ms
const PHOTO = 100_000_000; // pixels: nobody has to look at all of a photo of this size from near
const NEXT = "Next part you have not looked at closely";

/** A share of a picture in words, so that a rest is never rounded away. */
const percent = (share: number): string =>
  `${share >= 1 ? 100 : Math.min(99, Math.floor(share * 100))}%`;

/** Whether there is something to look at in a part: a picture, and on a slide not only glass. */
function findable(levels: Levels, isSlide: boolean): (part: Bounds) => boolean {
  if (!isSlide) return (part) => levels.hasPicture(part);
  const small = levels.small();
  const there = onGlass(small);
  const [across, down] = [small.width / levels.width, small.height / levels.height];
  return (part) => {
    if (!levels.hasPicture(part)) return false;
    const [x0, x1] = [Math.floor(part.x0 * across), Math.ceil(part.x1 * across)];
    for (let y = Math.floor(part.y0 * down); y < Math.min(small.height, part.y1 * down); y++)
      if (there.subarray(y * small.width + x0, y * small.width + x1).includes(1)) return true;
    return false;
  };
}

function onScreen({ stage }: Board): Bounds {
  const { clientWidth, clientHeight } = stage.host;
  return visiblePart(stage.view, clientWidth, clientHeight);
}

export function Overview({ board, levels }: { board: Board; levels: Levels }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const kept = useEditor((s) => s.workspace.work?.seen ?? null);
  const isSlide = useEditor((s) => !!s.workspace.item.ground?.microns);
  const taskId = useEditor((s) => s.workspace.task.id);
  const isPhoto =
    useEditor((s) => !s.workspace.item.ground) && levels.width * levels.height < PHOTO;
  const { stage } = board;
  usePlace(stage, taskId);
  const isPhone = useSmall();
  const isSmall = isPhone || stage.host.clientWidth < NARROW;
  const seen = useMemo(
    () => new Seen(levels.width, levels.height, findable(levels, isSlide), kept),
    [levels, kept, isSlide],
  );
  const [share, setShare] = useState(seen.share);
  const [isAll, setAll] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);

  const size = isSmall ? SIZE.small : SIZE.large;
  const scale = size / Math.max(levels.width, levels.height);
  const [width, height] = [levels.width * scale, levels.height * scale].map((n) =>
    Math.max(24, Math.round(n)),
  ) as [number, number];

  // The picture, and a veil over what nobody has looked at. The frame goes over it at every move.
  const still = useMemo(() => document.createElement("canvas"), []);
  const paint = useCallback(() => {
    const target = canvas.current;
    if (!target) return;
    const { x0, y0, x1, y1 } = onScreen(board);
    const ratio = target.width / width;
    const ctx = target.getContext("2d")!;
    const color = getComputedStyle(target);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(still, 0, 0);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    // From far in, the frame is still large enough to be found.
    const [w, h] = [Math.max(5, (x1 - x0) * scale), Math.max(5, (y1 - y0) * scale)];
    const [x, y] = [((x0 + x1) / 2) * scale - w / 2, ((y0 + y1) / 2) * scale - h / 2];
    for (const [line, wide] of [
      ["rgb(255 255 255 / 0.9)", 3.5],
      [color.getPropertyValue("--accent-frame"), 1.75],
    ] as const) {
      ctx.strokeStyle = line;
      ctx.lineWidth = wide;
      ctx.strokeRect(x, y, w, h);
    }
    setAll(x0 <= 0 && y0 <= 0 && x1 >= levels.width && y1 >= levels.height);
  }, [board, levels, scale, still, width]);

  const isTracked = !readOnly || !!kept;
  // biome-ignore lint/correctness/useExhaustiveDependencies: what was seen changes with its share
  useEffect(() => {
    const ratio = window.devicePixelRatio || 1;
    for (const each of [still, canvas.current!]) {
      each.width = Math.round(width * ratio);
      each.height = Math.round(height * ratio);
    }
    const ctx = still.getContext("2d")!;
    levels.drawAll(ctx, still.width, still.height);
    if (isTracked) {
      const veil = document.createElement("canvas");
      veil.width = still.width;
      veil.height = still.height;
      const over = veil.getContext("2d")!;
      over.fillStyle = "#000";
      const s = scale * ratio;
      for (const { x0, y0, x1, y1 } of seen.left()) {
        const [x, y] = [Math.floor(x0 * s), Math.floor(y0 * s)];
        over.fillRect(x, y, Math.ceil(x1 * s) - x, Math.ceil(y1 * s) - y);
      }
      ctx.globalAlpha = 0.42;
      ctx.drawImage(veil, 0, 0); // at once, or cells that share pixels would be darker there
    }
    paint();
  }, [share, seen, isTracked, levels, still, paint, width, height, scale]);

  useEffect(() => stage.onView(paint), [stage, paint]);

  useEffect(() => {
    if (readOnly) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (!seen.look(stage.view.scale >= CLOSE ? onScreen(board) : null)) return;
      setShare(seen.share);
      session.look(seen.text);
    }, MOMENT);
    return () => clearInterval(timer);
  }, [board, stage, seen, session, readOnly]);

  const next = useCallback((): boolean => {
    const { clientWidth, clientHeight } = stage.host;
    const close = Math.max(stage.view.scale, CLOSE);
    const { x0, y0, x1, y1 } = onScreen(board);
    // As much as the screen shows from near enough, around the same middle.
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    const [w, h] = [clientWidth / close / 2, clientHeight / close / 2];
    const isFar = close > stage.view.scale;
    const from = { x0: x - w, y0: y - h, x1: x + w, y1: y + h };
    // From the whole picture it starts at the top.
    const part = seen.next(isFar ? { ...from, x0: -2 * w, x1: 0, y0: -h, y1: h } : from);
    if (!part) toast("You have looked at all of it closely");
    else stage.moveTo({ scale: close, x: -part.x0 * close, y: -part.y0 * close });
    return !!part;
  }, [board, stage, seen]);
  useShortcuts(
    [{ keys: "shift+y", label: NEXT, group: "View", repeat: true, run: () => void next() }],
    !readOnly,
  );

  // Somebody who looks at it from near may want to know that a part is missing.
  useEffect(() => {
    if (isPhoto) return;
    const before = session.beforeSubmit;
    session.beforeSubmit = async () => {
      const problems = await before?.();
      const left = 1 - seen.share;
      if (problems?.length || left < 0.005 || left > 0.99) return problems;
      const sure = await confirm({
        title: `${percent(left)} of ${isSlide ? "what is on this slide" : "this picture"} was not looked at closely`,
        body: "It is dark in the small picture. Cancel to see the next part of it.",
        action: "Submit anyway",
      });
      if (sure) return;
      next();
      return [
        {
          annotation_id: null,
          field: "",
          message: "Not submitted. This is the next part to look at",
        },
      ];
    };
    return () => {
      session.beforeSubmit = before;
    };
  }, [session, seen, next, isSlide, isPhoto]);

  const go = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.type === "pointermove" && !event.currentTarget.hasPointerCapture(event.pointerId))
      return;
    if (event.type === "pointerdown") event.currentTarget.setPointerCapture(event.pointerId);
    const box = event.currentTarget.getBoundingClientRect();
    const { clientWidth, clientHeight } = stage.host;
    // From the whole picture, a click shows the place from near.
    const zoom = isAll ? CLOSE : stage.view.scale;
    stage.moveTo({
      scale: zoom,
      x: clientWidth / 2 - ((event.clientX - box.left) / scale) * zoom,
      y: clientHeight / 2 - ((event.clientY - box.top) / scale) * zoom,
    });
  };

  return (
    <div className={cn("rounded-lg bg-raised shadow-pop", isSmall ? "p-1" : "p-1.5")}>
      <canvas
        ref={canvas}
        aria-label="The whole picture. Click a place to go there"
        role="img"
        className="block cursor-pointer touch-none rounded-[7px] bg-canvas [--accent-frame:var(--accent)]"
        style={{ width, height }}
        onPointerDown={go}
        onPointerMove={go}
      />
      {!readOnly && (
        <div className={cn("flex items-center", isSmall ? "justify-center" : "gap-1 pt-1 pl-1.5")}>
          {!isSmall && (
            <span className="num min-w-0 flex-1 truncate text-caption text-ink-2" role="status">
              {share >= 1 ? "All looked at closely" : `${percent(share)} looked at closely`}
            </span>
          )}
          <IconButton
            icon={ScanEye}
            label={isSmall ? `${NEXT}. ${percent(share)} is done` : NEXT}
            keys="shift+y"
            size={isPhone ? "md" : "sm"}
            onClick={next}
          />
        </div>
      )}
    </div>
  );
}
