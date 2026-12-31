/**
 * Videos to compare: next to each other or one above the other, whichever shows them larger, and
 * played as one. What they should show stands above them, and the questions below.
 */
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
import { type PointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { clock } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Menu, Tooltip } from "@/ui";
import { Divider } from "../Frame";
import { Asks } from "./Asks";
import { type Clip, letter, plainText } from "./content";
import { useChat, useFocus } from "./context";
import { Prompt } from "./Responses";
import { arrange, type Playing, SPEEDS, type Together } from "./together";

const GAP = 12;
const LETTER = { above: 32, beside: 40 }; // the room it takes, in pixels

function usePlaying<T>(together: Together, select: (s: Playing) => T): T {
  return useStore(together.store, select);
}

export function Clips({
  clips,
  together,
  narrow,
  reference,
}: {
  clips: Clip[];
  together: Together;
  narrow: boolean;
  reference: boolean;
}) {
  const { flow } = useChat();
  const asked = clips.some(
    ({ id }) => flow.parts.find((p) => p.id === `responses/${id}`)?.questions.length,
  );
  const alone = usePlaying(together, (s) => s.alone);
  const ratios = usePlaying(together, (s) => s.ratios);
  const [room, ref] = useRoom();
  const shown = clips.filter(({ id }) => alone === null || alone === id);
  const { columns, width, isBeside } = arrange(
    shown.map(({ id }) => ratios[id] ?? 16 / 9),
    room,
    clips.length === 1 ? { gap: 0, above: 0, beside: 0 } : { gap: GAP, ...LETTER },
  );
  return (
    <>
      <Words room={room.width} narrow={narrow} reference={reference} />
      <div
        ref={ref}
        className={cn("relative flex-1", narrow ? "mx-2 min-h-40" : "mx-5 mt-1 min-h-60")}
      >
        <div
          className="absolute inset-0 grid content-center justify-center"
          style={{ gap: GAP, gridTemplateColumns: `repeat(${columns}, max-content)` }}
        >
          {clips.map((clip, i) => (
            <ClipView
              key={clip.id}
              clip={clip}
              name={letter(i)}
              together={together}
              hidden={!shown.includes(clip)}
              width={width}
              letterAt={clips.length === 1 ? null : isBeside ? "beside" : "above"}
            />
          ))}
        </div>
      </div>
      {!narrow && <ClipBar clips={clips} together={together} />}
      {!narrow && asked && (
        <div
          className="grid shrink-0 divide-x border-t"
          style={{ gridTemplateColumns: `repeat(${clips.length}, minmax(0, 1fr))` }}
        >
          <ClipAsks clips={clips} />
        </div>
      )}
    </>
  );
}

/** The questions about each video by itself. */
export function ClipAsks({ clips }: { clips: Clip[] }) {
  const { flow } = useChat();
  return clips.map(({ id }, i) => {
    const part = flow.parts.find((p) => p.id === `responses/${id}`);
    if (!part?.questions.length) return null;
    return (
      <section key={id} aria-label={`Video ${letter(i)}`} className="min-w-0 px-2.5 py-2">
        <h3 className="px-2.5 font-[640] text-ink-2">{letter(i)}</h3>
        <Asks part={part} />
      </section>
    );
  });
}

function useRoom(): [{ width: number; height: number }, (element: HTMLElement | null) => void] {
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const [element, ref] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setRoom({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [room, ref];
}

/** What the videos should show. A longer conversation is folded like in other comparisons. */
function Words({ room, narrow, reference }: { room: number; narrow: boolean; reference: boolean }) {
  const { content } = useChat();
  const { messages } = content;
  const text = messages.length === 1 ? plainText(messages[0]!.content) : null;
  if (!messages.length) return null;
  if (!text || content.reference)
    return (
      <div className={cn("flex shrink-0 flex-col", !narrow && "max-h-[36%]")}>
        <Prompt width={room} narrow={narrow} reference={reference} />
      </div>
    );
  return (
    <p
      data-part="messages/0"
      className={cn(
        "shrink-0 select-text overflow-y-auto whitespace-pre-wrap text-pretty",
        narrow
          ? "max-h-[22dvh] px-4 pt-3 pb-1.5 text-body"
          : "mx-auto max-h-[24%] max-w-[90ch] px-5 pt-4 pb-1 text-heading leading-normal",
      )}
    >
      {text}
    </p>
  );
}

function ClipView({
  clip,
  name,
  together,
  hidden,
  width,
  letterAt,
}: {
  clip: Clip;
  name: string;
  together: Together;
  hidden: boolean;
  width: number;
  letterAt: keyof typeof LETTER | null;
}) {
  const { flow } = useChat();
  const video = useRef<HTMLVideoElement>(null);
  const ratio = usePlaying(together, (s) => s.ratios[clip.id] ?? 16 / 9);
  const failed = usePlaying(together, (s) => s.failed.includes(clip.id));
  const alone = usePlaying(together, (s) => s.alone === clip.id);
  const active = useFocus((f) => f.part === `responses/${clip.id}`);
  useEffect(() => {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    return together.add(clip.id, video.current!, !still);
  }, [together, clip.id]);
  return (
    <section
      aria-label={`Video ${name}`}
      className={cn(letterAt === "beside" && "flex", hidden && "hidden")}
    >
      {letterAt && (
        <header
          className="flex shrink-0 items-center self-start"
          style={letterAt === "above" ? { height: LETTER.above } : { width: LETTER.beside }}
        >
          <Tooltip
            content={alone ? "Show all of them" : `Show only ${name}`}
            keys={name.toLowerCase()}
          >
            <button
              type="button"
              aria-pressed={alone}
              aria-label={alone ? "Show all of them" : `Show only ${name}`}
              onClick={() => together.show(clip.id)}
              className={cn(
                "flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-sm px-1.5 font-[640] text-body hover:bg-hover",
                letterAt === "above" ? "pointer-coarse:min-w-11" : "pointer-coarse:h-11 w-9",
                active && "bg-pressed",
              )}
            >
              {name}
              {alone && letterAt === "above" && (
                <span className="font-normal text-caption text-ink-3">only</span>
              )}
            </button>
          </Tooltip>
        </header>
      )}
      <div
        className="relative overflow-hidden rounded-md bg-sunken"
        style={{ width, aspectRatio: ratio }}
      >
        <video
          ref={video}
          src={clip.url}
          muted
          playsInline
          preload="auto"
          onClick={() => together.toggle()}
          onClickCapture={() => flow.read(`responses/${clip.id}`)}
          className={cn("size-full", failed && "invisible")}
        />
        {failed && (
          <p className="absolute inset-0 grid place-content-center px-6 text-pretty text-center text-ink-2">
            This video does not open. Its file is gone, or this browser cannot play its format.
          </p>
        )}
      </div>
    </section>
  );
}

/** Playing, on a line of its own; on a phone the thumb works with it. */
export function ClipBar({
  clips,
  together,
  small,
}: {
  clips: Clip[];
  together: Together;
  small?: boolean;
}) {
  const playing = usePlaying(together, (s) => s.playing);
  const speed = usePlaying(together, (s) => s.speed);
  const loop = usePlaying(together, (s) => s.loop);
  const size = small ? "md" : "sm";
  const speeds = (
    <Menu
      align="start"
      side="top"
      trigger={
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Speed ${speed}x`}
          className="num min-w-13 font-normal"
        >
          {speed}x{!small && <ChevronDown className="size-3 text-ink-3" aria-hidden />}
        </Button>
      }
      items={SPEEDS.toReversed().map((value) => ({
        label: `${value}x`,
        checked: value === speed,
        onSelect: () => together.setSpeed(value),
      }))}
    />
  );
  const back = (
    <IconButton
      icon={StepBack}
      label="One frame back"
      keys="arrowleft"
      side="top"
      size={size}
      onClick={() => together.step(-1)}
    />
  );
  const further = (
    <IconButton
      icon={StepForward}
      label="One frame further"
      keys="arrowright"
      side="top"
      size={size}
      onClick={() => together.step(1)}
    />
  );
  const play = (
    <IconButton
      icon={playing ? Pause : Play}
      label={playing ? "Pause" : "Play"}
      keys="space"
      side="top"
      size={small ? "lg" : "sm"}
      variant={small ? "secondary" : "ghost"}
      className={cn(small && "rounded-full")}
      onClick={() => together.toggle()}
    />
  );
  if (small) {
    return (
      <div className="shrink-0">
        <TimeLine together={together} className="mx-4 h-8" />
        <div className="flex h-14 items-center justify-between px-2 pb-1">
          {speeds}
          {back}
          {play}
          {further}
          <Sound clips={clips} together={together} />
        </div>
      </div>
    );
  }
  return (
    <div className="mx-5 my-2 flex h-9 shrink-0 items-center gap-1">
      {play}
      {back}
      {further}
      <Time together={together} />
      <TimeLine together={together} className="mx-2 h-8 flex-1" />
      {speeds}
      <Divider vertical />
      <IconButton
        icon={Repeat}
        label={loop ? "Stop at the end" : "Start again at the end"}
        keys="l"
        side="top"
        pressed={loop}
        onClick={() => together.setLoop(!loop)}
      />
      <Sound clips={clips} together={together} />
    </div>
  );
}

/** One of them is heard at a time. */
function Sound({ clips, together }: { clips: Clip[]; together: Together }) {
  const heard = usePlaying(together, (s) => s.heard);
  const sound = usePlaying(together, (s) => s.sound);
  const at = clips.findIndex((c) => c.id === sound);
  if (!heard.length) return <span className="w-10 md:hidden" />;
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={at < 0 ? "Turn sound on" : `Sound of ${letter(at)}`}
      title="Whose sound is on (M)"
      onClick={() => nextSound(clips, together)}
      className="min-w-11 px-2"
    >
      {at < 0 ? <VolumeX aria-hidden /> : <Volume2 aria-hidden />}
      {at >= 0 && clips.length > 1 && letter(at)}
    </Button>
  );
}
const nextSound = (clips: Clip[], together: Together) => {
  const { heard, sound } = together.state;
  const order = [null, ...clips.map((c) => c.id).filter((id) => heard.includes(id))];
  together.hear(order[(order.indexOf(sound) + 1) % order.length] ?? null);
};

function Time({ together }: { together: Together }) {
  const time = usePlaying(together, (s) => clock(s.time * 1000, 2));
  const duration = usePlaying(together, (s) => clock(s.duration * 1000, 2));
  return (
    <span translate="no" className="num ml-1 whitespace-nowrap text-ink-3 text-small">
      <span className="text-ink">{time}</span> / {duration}
    </span>
  );
}

function TimeLine({ together, className }: { together: Together; className?: string }) {
  const share = usePlaying(together, (s) => (s.duration ? s.time / s.duration : 0));
  const duration = usePlaying(together, (s) => s.duration);
  const goes = useRef(false);
  const go = (e: PointerEvent<HTMLDivElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    together.seek(((e.clientX - left) / width) * duration);
  };
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="Time"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration * 1000)}
      aria-valuenow={Math.round(share * duration * 1000)}
      aria-valuetext={clock(share * duration * 1000, 2)}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        goes.current = together.state.playing;
        together.pause();
        go(e);
      }}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && go(e)}
      onPointerUp={() => goes.current && together.play()}
      onPointerCancel={() => goes.current && together.play()}
      className={cn("group flex cursor-pointer touch-none items-center rounded-xs", className)}
    >
      <span className="relative h-1 w-full rounded-full bg-line-2 transition-[height] group-hover:h-1.5">
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-accent"
          style={{ width: `${share * 100}%` }}
        />
        <span
          className="-translate-x-1/2 -translate-y-1/2 absolute top-1/2 size-3 rounded-full bg-accent"
          style={{ left: `${share * 100}%` }}
        />
      </span>
    </div>
  );
}

/** Space and the arrows play here. In other chats they scroll. */
export function ClipKeys({ clips, together }: { clips: Clip[]; together: Together }) {
  const { flow } = useChat();
  const second = () => Math.round(1 / together.frame);
  const video = "Video";
  const letters = useMemo(
    () => clips.slice(0, 8).map((c, i) => [letter(i), c.id] as const),
    [clips],
  );
  useShortcuts([
    { keys: "space", label: "Play or pause", group: video, run: () => together.toggle() },
    {
      keys: "arrowleft",
      label: "One frame back",
      group: video,
      repeat: true,
      run: () => together.step(-1),
    },
    {
      keys: "arrowright",
      label: "One frame further",
      group: video,
      repeat: true,
      run: () => together.step(1),
    },
    {
      keys: "shift+arrowleft",
      label: "One second back",
      group: video,
      repeat: true,
      run: () => together.step(-second()),
    },
    {
      keys: "shift+arrowright",
      label: "One second further",
      group: video,
      repeat: true,
      run: () => together.step(second()),
    },
    { keys: "arrowdown", repeat: true, run: () => flow.tab(1) },
    { keys: "arrowup", repeat: true, run: () => flow.tab(-1) },
    { keys: "home", label: "To the start", group: video, run: () => together.seek(0) },
    {
      keys: "s",
      label: "Half speed, or normal speed",
      group: video,
      run: () => together.setSpeed(together.state.speed === 1 ? 0.5 : 1),
    },
    {
      keys: "l",
      label: "Start again at the end, or stop there",
      group: video,
      run: () => together.setLoop(!together.state.loop),
    },
    {
      keys: "m",
      label: "Sound of the next video",
      group: video,
      when: () => together.state.heard.length > 0,
      run: () => nextSound(clips, together),
    },
    ...(clips.length > 1
      ? letters.map(([name, id], i) => ({
          keys: name.toLowerCase(),
          label: i === 0 ? "Show only A, B and so on" : undefined,
          group: video,
          run: () => together.show(id),
        }))
      : []),
  ]);
  return null;
}
