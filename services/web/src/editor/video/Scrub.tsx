/**
 * Time on a phone: a strip that is the whole video, with what happens to the selected object in
 * it, and below it the buttons for playing and stepping. A swipe up opens the full timeline.
 */
import {
  ChevronFirst,
  ChevronLast,
  Ellipsis,
  Pause,
  Play,
  Repeat,
  Rows3,
  StepBack,
  StepForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { cn } from "@/lib/cn";
import { markable } from "@/lib/labels";
import { IconButton, Menu } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { asTrack, framesOf, toKeyframe } from "./acts";
import { usePlayer } from "./context";
import type { Follower } from "./follow/follower";
import { type Playback, RATES } from "./player";
import { marksOf, PLACES } from "./timeline/rows";
import { Tracks } from "./timeline/Timeline";
import { FrameNumber } from "./timeline/Transport";
import type { TimelineView } from "./timeline/view";
import { followedIn, isDrawn, partsOf } from "./tracks";

const OFF = createStore(() => ({ isOn: false }));
const SWIPE = 28; // pixels up or down that open or close the full timeline

export function Scrub({
  player,
  follower = null,
}: {
  player: Playback;
  follower?: Follower | null;
}) {
  const session = useSession();
  const [isOpen, setOpen] = useState(false);
  const view = useRef<TimelineView | null>(null);
  const playing = usePlayer(player, (s) => s.playing);
  const muted = usePlayer(player, (s) => s.muted);
  const isLooping = usePlayer(player, (s) => s.loop?.about != null);
  const hasMarks = useEditor((s) => markable(s.workspace.label_schema).length > 0);
  const rate = usePlayer(player, (s) => s.rate);
  const hasSound = useEditor((s) => s.workspace.item.peaks_url != null);
  const isFollowing = useStore(follower?.store ?? OFF, (s) => s.isOn);
  const swipe = useRef<number | null>(null);
  return (
    <section aria-label="Timeline" className="shrink-0">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-label={isOpen ? "Close the full timeline" : "Open the full timeline"}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          swipe.current = e.clientY;
        }}
        onPointerMove={(e) => {
          if (swipe.current === null || Math.abs(e.clientY - swipe.current) < SWIPE) return;
          setOpen(e.clientY < swipe.current);
          swipe.current = null;
        }}
        onPointerUp={() => {
          if (swipe.current !== null) setOpen(!isOpen);
          swipe.current = null;
        }}
        onClick={(e) => e.detail === 0 && setOpen(!isOpen)} // Enter and Space
        className="flex h-5 w-full touch-none items-center justify-center"
      >
        <span aria-hidden className="h-1 w-9 rounded-full bg-line-2" />
      </button>
      {isOpen ? (
        <div className="mx-2 flex h-[30dvh] flex-col overflow-hidden rounded-md bg-surface">
          <Tracks player={player} view={view} small />
        </div>
      ) : (
        <Strip player={player} onOpen={() => setOpen(true)} />
      )}
      <div className="flex h-13 items-center justify-between px-2">
        <span className="flex min-w-20 items-center">
          <FrameNumber player={player} brief />
          <span className="num whitespace-nowrap text-caption text-ink-3">
            / {player.count - 1}
          </span>
        </span>
        {hasMarks && (
          <IconButton
            icon={ChevronFirst}
            label="Previous keyframe"
            size="md"
            onClick={() => toKeyframe(session, player, -1)}
          />
        )}
        <IconButton
          icon={StepBack}
          label="One frame back"
          size="md"
          onClick={() => player.step(-1)}
        />
        <IconButton
          icon={playing ? Pause : Play}
          label={playing ? "Pause" : "Play"}
          size="lg"
          variant="secondary"
          className="rounded-full"
          onClick={() => player.toggle()}
        />
        <IconButton
          icon={StepForward}
          label="One frame further"
          size="md"
          onClick={() => player.step(1)}
        />
        {hasMarks && (
          <IconButton
            icon={ChevronLast}
            label="Next keyframe"
            size="md"
            onClick={() => toKeyframe(session, player, 1)}
          />
        )}
        <Menu
          side="top"
          trigger={<IconButton icon={Ellipsis} label="Playing" size="md" />}
          items={[
            !!player.loopAround && {
              label: isLooping ? "Stop the loop" : "Loop what happens around here",
              icon: Repeat,
              onSelect: () => player.loopAround?.(),
            },
            {
              label: isOpen ? "Close the full timeline" : "Open the full timeline",
              icon: Rows3,
              onSelect: () => setOpen(!isOpen),
            },
            !!follower?.engine && {
              label: "Follow what I draw",
              checked: isFollowing,
              onSelect: () => follower.turn(!isFollowing),
            },
            hasSound && {
              label: muted ? "Turn sound on" : "Turn sound off",
              icon: muted ? VolumeX : Volume2,
              onSelect: () => player.mute(!muted),
            },
            "line",
            ...RATES.filter((r) => r >= 0.25 && r <= 4)
              .toReversed()
              .map((value) => ({
                label: `${value}x`,
                checked: value === rate,
                onSelect: () => player.setRate(value),
              })),
          ]}
        />
      </div>
    </section>
  );
}

const MOST = 12; // thin lines that fit, when nothing is selected

/** The whole video as one line. A finger on it goes there. */
function Strip({ player, onOpen }: { player: Playback; onOpen: () => void }) {
  const classes = useClasses();
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const head = useRef<HTMLSpanElement>(null);
  const press = useRef<{ x: number; y: number; far: boolean } | null>(null);
  const { count } = player;
  const chosen = [...selected].flatMap((id) => labels.get(id) ?? []).slice(0, 3);
  const shown = useMemo(() => {
    const all = [...labels.values()].filter((l) => framesOf(l, player));
    return all.length > MOST ? [] : all;
  }, [labels, player]);
  const isMain = chosen.some((l) => framesOf(l, player));

  // Written straight into the page, in the moment in which the picture changes.
  useEffect(() => {
    const show = ({ frame }: { frame: number }) => {
      if (head.current)
        head.current.style.left = `${((Math.max(0, frame) + 0.5) / player.count) * 100}%`;
    };
    show(player.state);
    return player.store.subscribe(show);
  }, [player]);

  const go = (e: PointerEvent<HTMLDivElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    player.goto(Math.floor(((e.clientX - left) / width) * count));
  };
  const place = (from: number, to: number) => ({
    left: `${(from / count) * 100}%`,
    width: `max(2px, ${((to + 1 - from) / count) * 100}%)`,
  });
  const lines = isMain ? chosen : shown;

  return (
    // The buttons below do the same with a keyboard.
    <div
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        press.current = { x: e.clientX, y: e.clientY, far: false };
      }}
      onPointerMove={(e) => {
        const from = press.current;
        if (!from) return;
        const [dx, dy] = [e.clientX - from.x, e.clientY - from.y];
        if (!from.far && -dy > SWIPE && -dy > Math.abs(dx) * 1.5) {
          press.current = null;
          return onOpen();
        }
        from.far ||= Math.abs(dx) > 6;
        if (from.far) go(e);
      }}
      onPointerUp={(e) => {
        if (press.current && !press.current.far) go(e);
        press.current = null;
      }}
      onPointerCancel={() => {
        press.current = null;
      }}
      className="mx-5 touch-none py-1"
    >
      <div className="relative flex h-9 flex-col justify-center gap-px">
        <span aria-hidden className="absolute inset-0 rounded-xs bg-sunken" />
        {lines.map((label) => {
          const color = classes.get(label.class_id)?.color;
          const track = asTrack(label)?.data;
          const [first, last] = framesOf(label, player)!;
          const parts = track
            ? partsOf(track, count - 1)
            : [{ from: first, to: last, hidden: false }];
          // Keyframes of a tracker lie on top of each other here, and the bar alone says more.
          const drawn = track?.keyframes.filter(isDrawn) ?? [];
          const isDense = (last + 1 - first) / drawn.length < count / 50;
          return (
            <div
              key={label.id}
              className={cn(
                "relative shrink-0",
                isMain && lines.length === 1 ? "h-3.5" : lines.length > 6 ? "h-0.5" : "h-1",
              )}
            >
              {parts.map(({ from, to, hidden }) => (
                <span
                  key={from}
                  className={cn(
                    "absolute inset-y-0 rounded-[3px]",
                    hidden && "top-1/2 bottom-auto h-px",
                  )}
                  style={{ ...place(from, to), backgroundColor: color, opacity: hidden ? 0.5 : 1 }}
                />
              ))}
              {track &&
                followedIn(track, count - 1).map(([from, to]) => (
                  <span
                    key={from}
                    className="absolute inset-y-px bg-sunken opacity-60"
                    style={place(from, to)}
                  />
                ))}
              {isMain &&
                lines.length === 1 &&
                !isDense &&
                drawn.map(({ frame, hidden }) => (
                  <span
                    key={frame}
                    className={cn(
                      "-translate-x-1/2 absolute inset-y-0 my-auto size-2.5 rotate-45 rounded-[2px] border-2 border-ink bg-surface",
                      hidden && "opacity-50",
                    )}
                    style={{ left: `${((frame + 0.5) / count) * 100}%` }}
                  />
                ))}
            </div>
          );
        })}
        {!lines.length && labels.size > MOST && <Marks player={player} />}
        <span
          ref={head}
          aria-hidden
          className="-translate-x-1/2 -inset-y-1 absolute w-0.75 rounded-full bg-accent ring-2 ring-ground"
        />
      </div>
    </div>
  );
}

/**
 * Many labels at once: a line for each class with where there are any, and on it where objects
 * come and go and what people set for them.
 */
function Marks({ player }: { player: Playback }) {
  const classes = useClasses();
  const labels = useEditor((s) => s.labels);
  const lines = useMemo(() => marksOf(labels.values(), player), [labels, player]);
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${PLACES} ${lines.length}`}
      preserveAspectRatio="none"
      className="relative h-6 w-full"
    >
      {lines.map(({ classId, there, marks }, row) => (
        <g key={classId} stroke={classes.get(classId)?.color} fill="none">
          <path d={line(there, row, 0.4, 0.2)} strokeWidth={1} opacity={0.35} />
          <path d={line(marks, row, 0.1, 0.8)} strokeWidth={0.8} />
        </g>
      ))}
    </svg>
  );
}

const line = (places: Iterable<number>, row: number, top: number, height: number) =>
  [...places].map((x) => `M${x + 0.5} ${row + top}v${height}`).join("");
