/** Tracks, moments and sound over time, below the picture. Its upper edge can be dragged. */
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { markable } from "@/lib/labels";
import { ContextMenu, type MenuEntry } from "@/ui";
import { useClasses, useEditor, useSession } from "../../context";
import { useEditorActions } from "../../Frame";
import { ACTS, addMoment, here, keyOf } from "../acts";
import type { Playback } from "../player";
import { fitTo, ROW, RULER, WAVE } from "./rows";
import { Transport } from "./Transport";
import { type Hit, TimelineView } from "./view";

const HEIGHT = "oa-timeline-height";
const USUAL = 232;
const LEAST = 100;
const BAR = 36;

/** How high it is before anybody drags its edge: no higher than what can be marked needs. */
function useUsual(): number {
  const classes = markable(useEditor((s) => s.workspace.label_schema));
  const hasSound = useEditor((s) => s.workspace.item.peaks_url != null);
  if (classes.some((c) => c.kinds.some((kind) => kind !== "segment"))) return USUAL;
  const rows = (classes.length + (classes.length ? 1 : 0)) * ROW;
  return Math.min(USUAL, BAR + RULER + (hasSound ? WAVE : 0) + rows + 4);
}

/** @param children What else is in the bar above the rows. */
export function Timeline({ player, children }: { player: Playback; children?: ReactNode }) {
  const view = useRef<TimelineView | null>(null);
  const { trial } = useEditorActions();
  const usual = useUsual();
  const key = usual === USUAL ? HEIGHT : `${HEIGHT}-moments`;
  const [height, setHeight] = useState(() => Number(localStorage.getItem(key)) || usual);
  const start = useRef<{ y: number; height: number } | null>(null);
  const resize = (e: ReactPointerEvent) => {
    if (!start.current) return;
    const wanted = start.current.height + start.current.y - e.clientY;
    setHeight(Math.round(Math.max(LEAST, Math.min(window.innerHeight * 0.65, wanted))));
  };
  return (
    <section
      aria-label="Timeline"
      style={{ height, maxHeight: trial ? "45%" : "65vh" }}
      className="relative flex shrink-0 flex-col bg-surface"
    >
      <div
        aria-hidden
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { y: e.clientY, height };
        }}
        onPointerMove={resize}
        onPointerUp={() => {
          start.current = null;
          localStorage.setItem(key, String(height));
        }}
        onDoubleClick={() => setHeight(usual)}
        className="group absolute inset-x-0 top-0 z-10 grid h-2 cursor-row-resize place-items-center"
      >
        <span className="h-1 w-10 rounded-full transition-colors group-hover:bg-ink-4" />
      </div>
      <Transport player={player} view={view}>
        {children}
      </Transport>
      <Tracks player={player} view={view} />
    </section>
  );
}

/** The rows with tracks, moments and sound. */
export function Tracks({
  player,
  view,
  small = false,
}: {
  player: Playback;
  view: RefObject<TimelineView | null>;
  /** On a phone. */
  small?: boolean;
}) {
  const session = useSession();
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const peaksUrl = useEditor((s) => s.workspace.item.peaks_url);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [asked, setAsked] = useState<Hit>({ type: "nothing" });

  useEffect(() => {
    fitTo(small, markable(session.state.workspace.label_schema));
    const made = new TimelineView(scroller.current!, canvas.current!, session, player);
    view.current = made;
    const stop = new AbortController();
    if (peaksUrl)
      fetch(peaksUrl, { signal: stop.signal })
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(r)))
        // Without its waveform the sound still plays, so there is nothing to tell anybody.
        .then(
          (bytes) => made.setPeaks(new Int8Array(bytes)),
          () => {},
        );
    return () => {
      stop.abort();
      made.destroy();
    };
  }, [session, player, peaksUrl, view, small]);

  const items = (): MenuEntry[] => {
    if (asked.type === "lane") {
      const owner = classes.get(asked.classId);
      const { at, fps } = player;
      return [
        {
          label: `Mark one second as ${owner?.name ?? "moment"}`,
          onSelect: () =>
            addMoment(session, player, asked.classId, at, Math.min(player.count, at + fps) - 1),
        },
      ];
    }
    const at = here(session, player);
    return [
      ...ACTS.map((act) => ({
        label: act.label(at),
        icon: act.icon,
        keys: keyOf(act, player),
        disabled: !act.can(at),
        onSelect: () => act.run(at),
      })),
      "line",
      {
        label: at.tracks.length > 1 ? "Delete these tracks" : "Delete the whole track",
        keys: "delete",
        danger: true,
        onSelect: () => session.remove(at.tracks.map((l) => l.id)),
      },
    ];
  };

  return (
    <ContextMenu items={items()} disabled={small}>
      <div
        ref={scroller}
        data-timeline
        onContextMenuCapture={(e) => {
          const hit = view.current?.hitAt(e.nativeEvent) ?? { type: "nothing" };
          const label = "label" in hit ? hit.label : null;
          const usable = hit.type === "lane" || label?.kind !== "segment";
          if (readOnly || !usable || (hit.type !== "lane" && !label)) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          view.current?.ask(e.nativeEvent);
          setAsked(hit);
        }}
        className="min-h-0 flex-1 overflow-auto overscroll-contain"
      >
        <div className="min-w-full">
          <canvas
            ref={canvas}
            role="img"
            aria-label="Timeline of the video. The list of labels on the right works with the keyboard."
            className="sticky top-0 left-0 block touch-none"
          />
        </div>
      </div>
    </ContextMenu>
  );
}
