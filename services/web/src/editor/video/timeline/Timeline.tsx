/** Tracks, moments and sound over time, below the picture. Its upper edge can be dragged. */
import { Minus, Plus, UnfoldHorizontal } from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { markable } from "@/lib/labels";
import { ContextMenu, IconButton, type MenuEntry } from "@/ui";
import { useClasses, useEditor, useSession } from "../../context";
import { useEditorActions } from "../../Frame";
import { ACTS, addMoment, here, keyOf } from "../acts";
import type { Playback } from "../player";
import { fitTo, ROW, RULER } from "./rows";
import { type Hit, type Look, TimelineView } from "./view";

const HEIGHT = "oa-timeline-height";
const USUAL = 196;

/** As high as its rows, up to a height that people can change. @param head Above the names. */
export function Timeline({ player, head }: { player: Playback; head?: ReactNode }) {
  const view = useRef<TimelineView | null>(null);
  const { trial } = useEditorActions();
  const [look, setLook] = useState<Look>({ height: RULER + ROW, shown: "all" });
  const [most, setMost] = useState(() => Number(localStorage.getItem(HEIGHT)) || USUAL);
  const start = useRef<{ y: number; height: number } | null>(null);
  const height = Math.min(look.height, most);
  const tell = useCallback((now: Look) => {
    setLook((was) => (was.height === now.height && was.shown === now.shown ? was : now));
  }, []);
  const resize = (e: ReactPointerEvent) => {
    if (!start.current) return;
    const wanted = start.current.height + start.current.y - e.clientY;
    setMost(Math.round(Math.max(RULER + ROW, Math.min(window.innerHeight * 0.65, wanted))));
  };
  return (
    <section
      aria-label="Timeline"
      style={{ height, maxHeight: trial ? "45%" : "65vh" }}
      className="relative flex shrink-0 flex-col bg-surface"
    >
      <Tracks player={player} view={view} tell={tell} />
      <div
        aria-hidden
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { y: e.clientY, height };
        }}
        onPointerMove={resize}
        onPointerUp={() => {
          start.current = null;
          localStorage.setItem(HEIGHT, String(most));
        }}
        onDoubleClick={() => setMost(USUAL)}
        className="group absolute inset-x-0 top-0 grid h-1.5 cursor-row-resize place-items-center"
      >
        <span className="h-1 w-10 rounded-full transition-colors group-hover:bg-ink-4" />
      </div>
      <div className="absolute top-0 left-3 flex items-center" style={{ height: RULER - 1 }}>
        {head}
      </div>
      {look.shown !== "always" && (
        <div
          className={cn(
            "absolute top-0 right-1 flex items-center",
            look.shown === "part" && "bg-surface",
          )}
          style={{ height: RULER - 1 }}
        >
          {look.shown === "part" && (
            <>
              <IconButton
                icon={UnfoldHorizontal}
                label="Show the whole video"
                size="xs"
                onClick={() => view.current?.fit()}
              />
              <IconButton
                icon={Minus}
                label="Show more of the video"
                size="xs"
                onClick={() => view.current?.zoom(1 / 1.6)}
              />
            </>
          )}
          <IconButton
            icon={Plus}
            label="Show less, up to single frames"
            size="xs"
            onClick={() => view.current?.zoom(1.6)}
          />
        </div>
      )}
    </section>
  );
}

/** The rows with tracks, moments and sound. */
export function Tracks({
  player,
  view,
  tell,
  small = false,
}: {
  player: Playback;
  view: RefObject<TimelineView | null>;
  tell?: (look: Look) => void;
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

  // Before anybody sees it, because it says how high it has to be.
  useLayoutEffect(() => {
    fitTo(small, markable(session.state.workspace.label_schema));
    const made = new TimelineView(scroller.current!, canvas.current!, session, player, tell);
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
  }, [session, player, peaksUrl, view, tell, small]);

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
