/** The cameras above the channels, and the keys that play them. */
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { TextButton, Tooltip } from "@/ui";
import { useEditor } from "../context";
import { arrange } from "./arrange";
import { type Camera, Cameras, type Missing } from "./clock";
import type { Plot } from "./plot";
import { PlayButtons, Position } from "./Tools";
import { usePlot } from "./usePlot";

const LEAST = 96; // pixels of height
const CHANNELS = 170; // pixels that stay for what is below
const SHARE = { wide: 0.46, small: 0.34 }; // of the height of the editor at first
const STEP = 24; // pixels by which an arrow key changes the height
const place = (projectId: string) => `oa-cameras-${projectId}`;

/** The cameras beside the recording. null where there are none. */
export function useCameras(plot: Plot | null): Cameras | null {
  const beside = useEditor((s) => s.workspace.item.beside);
  const [cameras, setCameras] = useState<Cameras | null>(null);
  useEffect(() => {
    const films = (beside ?? []).filter((b) => b.fps || !b.item_id);
    if (!plot || !films.length) return;
    const made = new Cameras(plot, films);
    setCameras(made);
    if (import.meta.env.DEV) Object.assign(window, { cameras: made });
    return () => {
      setCameras(null);
      made.destroy();
    };
  }, [plot, beside]);
  return cameras;
}

export function CameraBand({ cameras, small }: { cameras: Cameras; small: boolean }) {
  return (
    <>
      <Sized shapes={small ? [] : shapesOf(cameras)}>
        {small ? <Swiped cameras={cameras} /> : <Together cameras={cameras} />}
      </Sized>
      {small && <ThumbPlayer cameras={cameras} />}
      <PlayKeys cameras={cameras} />
    </>
  );
}

// --- How high they are ---------------------------------------------------------------------------

const shapesOf = ({ all }: Cameras) => all.map(({ canvas }) => canvas.width / canvas.height);

/** Gives the cameras their height, which people drag at the lower edge. */
function Sized({ shapes, children }: { shapes: number[]; children: React.ReactNode }) {
  const { id } = useEditor((s) => s.workspace.project);
  const box = useRef<HTMLDivElement>(null);
  const [{ room, width }, setRoom] = useState({ room: 0, width: 0 });
  const [wanted, setWanted] = useState(() => Number(localStorage.getItem(place(id))) || null);
  const isNarrow = room > 0 && window.matchMedia("(max-width: 767px)").matches;
  const most = Math.max(LEAST, room - CHANNELS);
  const share = Math.max(LEAST, room * (isNarrow ? SHARE.small : SHARE.wide));
  // Four cameras in a row need less than that, and the channels get the rest.
  const tops = shapes.length && width ? arrange(shapes, width, share).map((p) => p.top) : [0];
  const first = share - 2 * Math.min(...tops);
  const height = Math.round(Math.max(LEAST, Math.min(most, wanted ?? first)));
  useEffect(() => {
    const parent = box.current!.parentElement!;
    const size = new ResizeObserver(() =>
      setRoom({ room: parent.clientHeight, width: parent.clientWidth }),
    );
    size.observe(parent);
    return () => size.disconnect();
  }, []);
  const change = (next: number) => {
    const kept = Math.round(Math.max(LEAST, Math.min(most, next)));
    setWanted(kept);
    localStorage.setItem(place(id), String(kept));
  };
  const drag = useRef<{ y: number; height: number } | null>(null);
  const end = () => {
    drag.current = null;
  };
  return (
    <>
      <div ref={box} style={{ height }} className="relative shrink-0 overflow-hidden bg-sunken">
        {room > 0 && children}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-label="Height of the cameras"
        aria-orientation="horizontal"
        aria-valuemin={LEAST}
        aria-valuemax={most}
        aria-valuenow={height}
        onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { y: event.clientY, height };
        }}
        onPointerMove={({ clientY }) => {
          if (drag.current) change(drag.current.height + clientY - drag.current.y);
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onDoubleClick={() => {
          localStorage.removeItem(place(id));
          setWanted(null);
        }}
        onKeyDown={(event) => {
          const by = { ArrowUp: -STEP, ArrowDown: STEP }[event.key];
          if (!by) return;
          event.preventDefault();
          change(height + by);
        }}
        className="group relative z-3 -my-1 h-2 shrink-0 cursor-ns-resize touch-none pointer-coarse:-my-3 pointer-coarse:h-6"
      >
        <span className="absolute inset-x-0 top-1/2 h-px bg-line transition-colors group-hover:bg-accent group-focus-visible:bg-accent" />
        <span className="absolute top-1/2 left-1/2 h-1 w-10 -translate-1/2 rounded-full bg-line-2 transition-colors group-hover:bg-accent" />
      </div>
    </>
  );
}

// --- The pictures ----------------------------------------------------------------------------------

/** All of them beside each other, or one large with the others at its side. */
function Together({ cameras }: { cameras: Cameras }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const large = useStore(cameras.store, (s) => s.large);
  useEffect(() => {
    const { current } = box;
    const observer = new ResizeObserver(() =>
      setSize({ width: current!.clientWidth, height: current!.clientHeight }),
    );
    observer.observe(current!);
    return () => observer.disconnect();
  }, []);
  const places = size.width ? arrange(shapesOf(cameras), size.width, size.height, large) : [];
  return (
    <div ref={box} className="absolute inset-0">
      {places.map(({ left, top, width, height }, i) => {
        const camera = cameras.all[i]!;
        const picture = <Picture cameras={cameras} camera={camera} i={i} />;
        const style = { left, top, width, height };
        if (cameras.all.length < 2)
          return (
            <div key={i} style={style} className="absolute">
              {picture}
            </div>
          );
        return (
          <Tooltip
            key={i}
            content={large === i ? "All the same size" : "Make it large"}
            keys={`shift+${i + 1}`}
          >
            <button
              type="button"
              aria-label={`${camera.view.name}, ${large === i ? "make all the same size" : "make it large"}`}
              aria-pressed={large === i}
              style={style}
              onClick={() => cameras.enlarge(i)}
              className="absolute -outline-offset-2"
            >
              {picture}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** One at a time, and the next with a swipe. */
function Swiped({ cameras }: { cameras: Cameras }) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  useEffect(() => cameras.show([at]), [cameras, at]);
  const many = cameras.all.length > 1;
  return (
    <>
      <div
        ref={box}
        onScroll={({ currentTarget: { scrollLeft, clientWidth } }) =>
          setAt(Math.round(scrollLeft / clientWidth))
        }
        className="flex h-full snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]"
      >
        {cameras.all.map((camera, i) => (
          <div key={i} className="size-full shrink-0 snap-center">
            <Picture cameras={cameras} camera={camera} i={i} />
          </div>
        ))}
      </div>
      {many && (
        <div className="absolute inset-x-0 bottom-0 flex justify-center">
          {cameras.all.map(({ view }, i) => (
            <button
              key={i}
              type="button"
              aria-label={view.name}
              aria-pressed={i === at}
              onClick={() => {
                const { current } = box;
                current!.scrollTo({ left: i * current!.clientWidth });
              }}
              className="grid h-11 w-8 place-items-center"
            >
              <span
                className={cn(
                  "size-2 rounded-full ring-1 ring-black/40",
                  i === at ? "bg-white" : "bg-white/45",
                )}
              />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function Picture({ cameras, camera, i }: { cameras: Cameras; camera: Camera; i: number }) {
  const plot = usePlot();
  const box = useRef<HTMLDivElement>(null);
  const missing = useStore(cameras.store, (s) => s.missing[i] ?? null);
  const failed = useStore(cameras.store, (s) => s.failed[i]);
  useEffect(() => {
    const { canvas } = camera;
    canvas.style.cssText = "display:block;width:100%;height:100%;object-fit:contain";
    box.current!.prepend(canvas);
    // Some browsers play only what is part of the page.
    const video = camera.player?.video;
    if (video) {
      video.className = "pointer-events-none absolute bottom-0 left-0 size-px opacity-0";
      video.ariaHidden = "true";
      canvas.after(video);
    }
    return () => {
      canvas.remove();
      video?.remove();
    };
  }, [camera]);
  const why = whyEmpty(camera, missing, (ms) => plot.scale.at(ms, 100));
  return (
    <div ref={box} className="relative size-full overflow-hidden text-left">
      {(why || failed) && (
        <div className="absolute inset-0 grid place-items-center bg-sunken p-3 text-center text-caption text-ink-2">
          {why ?? (
            <span>
              This video could not be loaded.{" "}
              <TextButton onClick={() => camera.player?.retry()}>Try again</TextButton>
            </span>
          )}
        </div>
      )}
      <span className="absolute top-1.5 left-1.5 max-w-[calc(100%-0.75rem)] truncate rounded-xs bg-black/60 px-1.5 py-0.5 text-caption text-white">
        {camera.view.name}
      </span>
    </div>
  );
}

function whyEmpty(camera: Camera, missing: Missing, at: (ms: number) => string): string | null {
  const { view } = camera;
  if (view.error) return view.error;
  if (!camera.player) return "This video is still being prepared. Open the task again in a moment.";
  if (missing === "before") return `Begins to film at ${at(view.at_ms ?? 0)}`;
  if (missing === "after") return `Stopped filming at ${at(camera.timeOf(camera.count))}`;
  return null;
}

// --- Playing ----------------------------------------------------------------------------------------

/** On a phone, right below the picture. On every other screen these are in the row below the work. */
function ThumbPlayer({ cameras }: { cameras: Cameras }) {
  return (
    <div className="flex h-12 shrink-0 items-center gap-0.5 border-line border-b px-1.5">
      <PlayButtons cameras={cameras} size="md" />
      <span className="ml-auto">
        <Position />
      </span>
    </div>
  );
}

function PlayKeys({ cameras }: { cameras: Cameras }) {
  const plot = usePlot();
  const group = "Cameras";
  useShortcuts([
    { keys: "space", label: "Play or stop", group, run: () => cameras.toggle() },
    { keys: ",", label: "One frame back", group, repeat: true, run: () => cameras.step(-1) },
    { keys: ".", label: "One frame on", group, repeat: true, run: () => cameras.step(1) },
    { keys: "<", label: "Half the speed", group, run: () => cameras.faster(-1) },
    { keys: ">", label: "Double the speed", group, run: () => cameras.faster(1) },
    {
      keys: "pagedown",
      label: "The next part of the recording",
      group: "Finding the way",
      repeat: true,
      run: () => plot.page(1),
    },
    {
      keys: "pageup",
      label: "The part before",
      group: "Finding the way",
      repeat: true,
      run: () => plot.page(-1),
    },
  ]);
  useShortcuts(
    cameras.all.slice(0, 9).map(({ view }, i) => ({
      keys: `shift+${i + 1}`,
      label: `Make ${view.name} large, or all the same size`,
      group,
      run: () => cameras.enlarge(i),
    })),
    cameras.all.length > 1,
  );
  return null;
}
