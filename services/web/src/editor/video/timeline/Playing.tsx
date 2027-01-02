/** The left end of the row below the picture: playing, stepping, where it is, and how fast. */
import {
  ChevronDown,
  Pause,
  Play,
  Repeat,
  StepBack,
  StepForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { clock } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Menu, Tooltip } from "@/ui";
import { useEditor } from "../../context";
import { usePlayer } from "../context";
import { type Playback, RATES } from "../player";

export function Playing({ player }: { player: Playback }) {
  const playing = usePlayer(player, (s) => s.playing);
  const isLooping = usePlayer(player, (s) => s.loop?.about != null);
  return (
    <>
      <IconButton
        icon={StepBack}
        label="One frame back"
        keys="arrowleft"
        onClick={() => player.step(-1)}
      />
      <IconButton
        icon={playing ? Pause : Play}
        label={playing ? "Pause" : "Play"}
        keys="space"
        onClick={() => player.toggle()}
      />
      <IconButton
        icon={StepForward}
        label="One frame further"
        keys="arrowright"
        onClick={() => player.step(1)}
      />
      <FrameNumber player={player} />
      <Speed player={player} />
      {isLooping && (
        <IconButton
          icon={Repeat}
          label="Stop repeating"
          keys="shift+space"
          pressed
          onClick={() => player.loopAround?.()}
        />
      )}
    </>
  );
}

/** The frame that somebody typed: its number, or a time such as 1:23.4. */
export function frameOf(text: string, fps: number): number | null {
  const parts = text.trim().split(":").map(Number);
  if (!text.trim() || parts.some(Number.isNaN)) return null;
  if (!/[:.]/.test(text)) return parts[0]!;
  return Math.floor(parts.reduce((sum, part) => sum * 60 + part, 0) * fps + 1e-6);
}

/**
 * The time, and the frame on screen. Both are written straight into the page, in the moment in
 * which the picture changes, because React would be a moment late. A click makes it a field to go
 * somewhere.
 */
export function FrameNumber({ player, brief = false }: { player: Playback; brief?: boolean }) {
  const [typing, setTyping] = useState(false);
  const number = useRef<HTMLSpanElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  useShortcuts([{ keys: "g", label: "Go to a frame", group: "Video", run: () => setTyping(true) }]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: typing brings the elements back
  useEffect(() => {
    const show = ({ frame }: { frame: number }) => {
      if (number.current) number.current.textContent = frame < 0 ? "–" : String(frame);
      if (time.current) time.current.textContent = timeOf(Math.max(0, frame), player.fps);
    };
    show(player.state);
    return player.store.subscribe(show);
  }, [player, typing]);
  const last = player.count - 1;
  // As wide for every frame, so that nothing beside it moves while it plays.
  const width = {
    minWidth: `${String(last).length + (brief ? 0 : timeOf(last, player.fps).length) + 2.5}ch`,
  };
  if (typing)
    return (
      <input
        // biome-ignore lint/a11y/noAutofocus: people just asked for it
        autoFocus
        aria-label="Go to frame"
        defaultValue={player.at}
        onFocus={(e) => e.target.select()}
        onBlur={() => setTyping(false)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== "Escape") return;
          const frame = e.key === "Enter" ? frameOf(e.currentTarget.value, player.fps) : null;
          setTyping(false);
          if (frame !== null) player.goto(frame);
        }}
        style={{ ...width, width: 0 }}
        className="num mx-1 h-7 rounded-xs border border-accent bg-surface px-1.5 text-ink outline-none"
      />
    );
  return (
    <Tooltip content="Go to a frame or a time" keys="g">
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setTyping(true)}
        style={width}
        className="num justify-start gap-2 px-2 font-normal"
      >
        {!brief && <span ref={time} translate="no" className="text-ink" />}
        <span
          ref={number}
          data-frame
          translate="no"
          className={brief ? "text-ink" : "text-ink-3"}
        />
      </Button>
    </Tooltip>
  );
}

const timeOf = (frame: number, fps: number): string => clock((frame * 1000) / fps + 0.001, 2);

/** How fast it plays, and what else people set for it now and then. */
function Speed({ player }: { player: Playback }) {
  const rate = usePlayer(player, (s) => s.rate);
  const muted = usePlayer(player, (s) => s.muted);
  const isLooping = usePlayer(player, (s) => s.loop?.about != null);
  const hasSound = useEditor((s) => s.workspace.item.peaks_url != null);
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
            size="sm"
            variant="ghost"
            aria-label={`Speed ${rate}x`}
            className="num gap-1 px-2 font-normal"
          >
            {rate}x
            <ChevronDown className="size-3! text-ink-3" aria-hidden />
          </Button>
        }
        items={[
          ...RATES.toReversed().map((value) => ({
            label: `${value}x`,
            checked: value === rate,
            onSelect: () => player.setRate(value),
          })),
          (!!player.loopAround || hasSound) && "line",
          !!player.loopAround && {
            label: isLooping ? "Stop repeating" : "Repeat what happens here",
            icon: Repeat,
            keys: "shift+space",
            onSelect: () => player.loopAround?.(),
          },
          hasSound && {
            label: muted ? "Turn sound on" : "Turn sound off",
            icon: muted ? VolumeX : Volume2,
            onSelect: () => player.mute(!muted),
          },
        ]}
      />
    </span>
  );
}
