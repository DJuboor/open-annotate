/**
 * The bar above the timeline: playing, stepping, the frame number, speed and sound. What is said
 * elsewhere too goes first where it is narrow: the time, then the zoom, which the wheel does too.
 */
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronDown,
  Pause,
  Play,
  Repeat,
  StepBack,
  StepForward,
  UnfoldHorizontal,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { clock } from "@/lib/format";
import { markable } from "@/lib/labels";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Kbd, Menu, Swatch } from "@/ui";
import { useClasses, useEditor, useSession } from "../../context";
import { Divider } from "../../Frame";
import { toKeyframe } from "../acts";
import { usePlayer } from "../context";
import { type Playback, RATES } from "../player";
import type { TimelineView } from "./view";

export function Transport({
  player,
  view,
  children,
}: {
  player: Playback;
  view: RefObject<TimelineView | null>;
  children?: ReactNode;
}) {
  const session = useSession();
  const playing = usePlayer(player, (s) => s.playing);
  const muted = usePlayer(player, (s) => s.muted);
  const isLooping = usePlayer(player, (s) => s.loop?.about != null);
  const hasMarks = useEditor((s) => markable(s.workspace.label_schema).length > 0);
  const hasSound = useEditor((s) => s.workspace.item.peaks_url != null);
  return (
    <div className="@container flex h-9 shrink-0 items-center gap-0.5 border-b pr-2 pl-1.5">
      {hasMarks && (
        <IconButton
          icon={ArrowLeftToLine}
          label="Previous keyframe"
          keys="arrowup"
          side="top"
          size="xs"
          onClick={() => toKeyframe(session, player, -1)}
        />
      )}
      <IconButton
        icon={StepBack}
        label="One frame back"
        keys="arrowleft"
        side="top"
        size="xs"
        onClick={() => player.step(-1)}
      />
      <IconButton
        icon={playing ? Pause : Play}
        label={playing ? "Pause" : "Play"}
        keys="space"
        side="top"
        size="xs"
        onClick={() => player.toggle()}
      />
      <IconButton
        icon={StepForward}
        label="One frame further"
        keys="arrowright"
        side="top"
        size="xs"
        onClick={() => player.step(1)}
      />
      {hasMarks && (
        <IconButton
          icon={ArrowRightToLine}
          label="Next keyframe"
          keys="arrowdown"
          side="top"
          size="xs"
          onClick={() => toKeyframe(session, player, 1)}
        />
      )}
      {player.loopAround && (
        <IconButton
          icon={Repeat}
          label="Loop what happens around this frame"
          keys="shift+space"
          side="top"
          size="xs"
          className="@max-[31rem]:hidden"
          variant={isLooping ? "secondary" : "ghost"}
          aria-pressed={isLooping}
          onClick={() => player.loopAround?.()}
        />
      )}
      <Divider vertical />
      <FrameNumber player={player} />
      <Divider vertical />
      <Speed player={player} />
      {hasSound && (
        <IconButton
          icon={muted ? VolumeX : Volume2}
          label={muted ? "Turn sound on" : "Turn sound off"}
          side="top"
          size="xs"
          onClick={() => player.mute(!muted)}
        />
      )}
      <OpenMoment player={player} />
      <span className="flex-1" />
      {children}
      <span className="flex gap-0.5 @max-[37rem]:hidden">
        <IconButton
          icon={ZoomOut}
          label="Show more of the video"
          side="top"
          size="xs"
          onClick={() => view.current?.zoom(1 / 1.6)}
        />
        <IconButton
          icon={ZoomIn}
          label="Show less, up to single frames"
          side="top"
          size="xs"
          onClick={() => view.current?.zoom(1.6)}
        />
        <IconButton
          icon={UnfoldHorizontal}
          label="Show the whole video"
          side="top"
          size="xs"
          onClick={() => view.current?.fit()}
        />
      </span>
    </div>
  );
}

/**
 * The frame on screen. It is written straight into the page, in the moment in which the picture
 * changes, because React would be a moment late. A click makes it a field to go somewhere.
 */
export function FrameNumber({ player, brief = false }: { player: Playback; brief?: boolean }) {
  const [typing, setTyping] = useState(false);
  const number = useRef<HTMLSpanElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  useShortcuts([{ keys: "g", label: "Go to a frame", group: "Video", run: () => setTyping(true) }]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: typing brings the elements back
  useEffect(() => {
    const show = ({ frame }: { frame: number }) => {
      if (!number.current || !time.current) return;
      number.current.textContent = frame < 0 ? "–" : String(frame);
      time.current.textContent = clock((Math.max(0, frame) * 1000) / player.fps + 0.001, 2);
    };
    show(player.state);
    return player.store.subscribe(show);
  }, [player, typing]);
  const go = (text: string) => {
    setTyping(false);
    const frame = Number.parseInt(text, 10);
    if (Number.isFinite(frame)) player.goto(frame);
  };
  const last = String(player.count - 1);
  return (
    <span className="flex items-center gap-1.5 px-1 text-ink-2">
      {!brief && <span className="@max-[46rem]:hidden">Frame</span>}
      {typing ? (
        <input
          // biome-ignore lint/a11y/noAutofocus: people just asked for it
          autoFocus
          inputMode="numeric"
          aria-label="Go to frame"
          defaultValue={player.at}
          onFocus={(e) => e.target.select()}
          onBlur={() => setTyping(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter") go(e.currentTarget.value);
            if (e.key === "Escape") setTyping(false);
          }}
          style={{ width: `${last.length + 2}ch` }}
          className="num h-6 rounded-xs border border-accent bg-surface px-1.5 text-right text-ink outline-none"
        />
      ) : (
        <button
          type="button"
          title="Go to a frame (G)"
          onClick={() => setTyping(true)}
          style={{ width: `${last.length + 2}ch` }}
          className="num h-6 rounded-xs px-1.5 text-right font-medium text-ink hover:bg-hover"
        >
          <span ref={number} data-frame translate="no" />
        </button>
      )}
      <span
        className={cn("num whitespace-nowrap text-ink-3 @max-[31rem]:hidden", brief && "hidden")}
      >
        of {last}
      </span>
      <span
        ref={time}
        translate="no"
        className={cn("num ml-2 min-w-14 text-ink-3 @max-[46rem]:hidden", brief && "hidden")}
      />
    </span>
  );
}

function Speed({ player }: { player: Playback }) {
  const rate = usePlayer(player, (s) => s.rate);
  return (
    <span
      className="contents"
      onKeyDownCapture={(event) => {
        // The button keeps the focus after a speed was chosen, and space has to play then.
        if (event.key !== " " || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        player.toggle();
      }}
    >
      <Menu
        align="start"
        side="top"
        trigger={
          <Button
            size="xs"
            variant="ghost"
            aria-label={`Speed ${rate}x`}
            className="num min-w-12 font-normal"
          >
            {rate}x
            <ChevronDown className="size-3 text-ink-3" aria-hidden />
          </Button>
        }
        items={RATES.toReversed().map((value) => ({
          label: `${value}x`,
          checked: value === rate,
          onSelect: () => player.setRate(value),
        }))}
      />
    </span>
  );
}

/** Says that a moment was started and how to end it. */
function OpenMoment({ player }: { player: Playback }) {
  const moment = usePlayer(player, (s) => s.moment);
  const owner = useClasses().get(moment?.class_id ?? "");
  if (!moment || !owner) return null;
  return (
    <span className="ml-2 flex min-w-0 items-center gap-1.5 text-caption text-ink-2">
      <Swatch color={owner.color} />
      End
      <Kbd keys="o" />
      <span className="truncate">{owner.name}</span>
    </span>
  );
}
