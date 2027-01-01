/**
 * Listening to recordings wherever they are shown. The whole page has one player, so that only one
 * of them is heard at a time, and it goes on while somebody scrolls.
 */
import { Pause, Play } from "lucide-react";
import { type MouseEvent, useEffect } from "react";
import { create } from "zustand";
import { cn } from "@/lib/cn";
import { clock } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { toast } from "./feedback";
import { Tooltip } from "./overlay";

/** A recording with a link to it. */
export interface Recording {
  id: string;
  sound_url?: string | null;
  thumb_url?: string | null;
  duration_ms?: number | null;
}

interface Playing {
  id: string | null;
  isPlaying: boolean;
  /** How much of it was heard, from 0 to 1. */
  share: number;
}

const usePlayer = create<Playing>()(() => ({ id: null, isPlaying: false, share: 0 }));
let player: HTMLAudioElement | undefined;
let last: Recording | null = null;

function follow(): void {
  if (!player || player.paused) return;
  usePlayer.setState({ share: player.currentTime / (player.duration || 1) });
  requestAnimationFrame(follow);
}

function load(recording: Recording): HTMLAudioElement {
  if (!player) {
    player = new Audio();
    player.onplay = () => {
      usePlayer.setState({ isPlaying: true });
      follow();
    };
    player.onpause = () => usePlayer.setState({ isPlaying: false });
    player.onended = () => usePlayer.setState({ isPlaying: false, share: 0 });
    player.onerror = () => {
      if (!usePlayer.getState().id) return;
      stopSound();
      toast("This recording could not be played. Load the page again and try once more");
    };
  }
  if (usePlayer.getState().id !== recording.id) {
    last = recording;
    player.src = recording.sound_url!;
    usePlayer.setState({ id: recording.id, isPlaying: false, share: 0 });
  }
  return player;
}

/** Plays a recording, or pauses it when it is the one that is heard. */
export function toggleSound(wanted?: Recording | null): void {
  const recording = wanted ?? last;
  if (!recording?.sound_url) return;
  const sound = load(recording);
  // Pausing before it has begun rejects the promise, and there is nothing to say about that.
  if (sound.paused) sound.play().catch(() => {});
  else sound.pause();
}

/** Plays a recording from its start, instead of what is heard now. */
export function playSound(recording: Recording): void {
  if (!recording.sound_url) return;
  const sound = load(recording);
  sound.currentTime = 0;
  sound.play().catch(() => {});
}

/** Stops a recording, unless another one is heard by now. */
export function stopSoundOf({ id }: Recording): void {
  if (usePlayer.getState().id === id) stopSound();
}

function playFrom(recording: Recording, share: number): void {
  const sound = load(recording);
  const go = () => {
    sound.currentTime = share * sound.duration;
    usePlayer.setState({ share });
  };
  if (sound.readyState > 0) go();
  else sound.addEventListener("loadedmetadata", go, { once: true });
  sound.play().catch(() => {});
}

function stopSound(): void {
  last = null;
  usePlayer.setState({ id: null, isPlaying: false, share: 0 });
  player?.pause();
  player?.removeAttribute("src");
}

/**
 * Space plays and pauses the recording that somebody is at, or the one that was played last.
 * Whoever leaves the page does not hear it any more.
 */
export function useSoundKey(
  current: Recording | null | undefined,
  { enabled = true, inSheet = false } = {},
): void {
  useShortcuts(
    [
      {
        keys: "space",
        label: "Play or pause",
        group: "Sound",
        inSheet,
        // On another button, Space presses that one.
        when: (e) =>
          !!(current ?? last)?.sound_url &&
          !(e.target as Element).closest("button:not([data-sound]), a"),
        run: () => toggleSound(current),
      },
    ],
    enabled,
  );
  useEffect(() => stopSound, []);
}

export function PlayButton({
  recording,
  onPlay,
  className,
}: {
  recording: Recording;
  /** It is the one that somebody is at now. */
  onPlay?: () => void;
  className?: string;
}) {
  const isPlaying = usePlayer((s) => s.isPlaying && s.id === recording.id);
  const label = isPlaying ? "Pause" : "Play";
  const Icon = isPlaying ? Pause : Play;
  return (
    <Tooltip content={label} keys="space">
      <button
        type="button"
        data-sound
        aria-label={label}
        disabled={!recording.sound_url}
        onClick={(e) => {
          e.stopPropagation();
          onPlay?.();
          toggleSound(recording);
        }}
        className={cn(
          "relative grid size-11 shrink-0 place-items-center rounded-full transition-[background-color,color,scale] active:scale-[0.94] disabled:opacity-40",
          isPlaying
            ? "bg-accent text-on-accent"
            : "bg-pressed text-ink hover:bg-ink hover:text-canvas",
          className,
        )}
      >
        <Icon className={cn("size-[42%] fill-current", !isPlaying && "ml-[8%]")} aria-hidden />
      </button>
    </Tooltip>
  );
}

/** The shape of a recording as a picture, where no word is said that could stand for it. */
export const SoundWave = ({
  recording,
  className,
}: {
  recording: Recording;
  className?: string;
}) =>
  recording.thumb_url ? (
    <img
      src={recording.thumb_url}
      alt=""
      loading="lazy"
      draggable={false}
      className={cn("block w-full object-fill dark:brightness-140", className)}
    />
  ) : null;

/** The shape of a recording. It fills up while it is played, and a click into it goes there. */
export function SoundShape({
  recording,
  onPlay,
  className,
}: {
  recording: Recording;
  onPlay?: () => void;
  className?: string;
}) {
  const share = usePlayer((s) => (s.id === recording.id ? s.share : null));
  const goThere = (e: MouseEvent) => {
    e.stopPropagation();
    const { left, width } = e.currentTarget.getBoundingClientRect();
    onPlay?.();
    playFrom(recording, Math.min(1, Math.max(0, (e.clientX - left) / width)));
  };
  const shape = (look: string, clip?: string) =>
    recording.thumb_url && (
      <img
        src={recording.thumb_url}
        alt=""
        loading="lazy"
        draggable={false}
        className={cn("absolute inset-0 size-full object-fill dark:brightness-140", look)}
        style={{ clipPath: clip }}
      />
    );
  return (
    <button
      type="button"
      data-sound
      tabIndex={-1}
      aria-label="Play from here"
      disabled={!recording.sound_url}
      onClick={goThere}
      className={cn("relative block min-w-0 flex-1", className)}
    >
      {shape(share === null ? "" : "opacity-35")}
      {share !== null && (
        <>
          {shape("", `inset(0 ${100 - share * 100}% 0 0)`)}
          <span
            aria-hidden
            className="absolute inset-y-0 w-px bg-ink"
            style={{ left: `${share * 100}%` }}
          />
        </>
      )}
    </button>
  );
}

/** How long a recording is, and while it is played where. */
export function SoundLength({
  recording,
  className,
}: {
  recording: Recording;
  className?: string;
}) {
  const share = usePlayer((s) => (s.id === recording.id ? s.share : null));
  const length = recording.duration_ms;
  if (length == null) return null;
  return (
    <span translate="no" className={cn("num shrink-0 text-ink-3", className)}>
      {share !== null && `${clock(share * length, 0)} / `}
      {clock(length, 0)}
    </span>
  );
}

/** A recording by itself: large, with everything there is to listen to it. */
export function SoundPlayer({
  recording,
  isLarge = false,
  hasKey = true,
  className,
}: {
  recording: Recording;
  isLarge?: boolean;
  /** Space plays it. That can be true for one of several. */
  hasKey?: boolean;
  className?: string;
}) {
  useSoundKey(recording, { enabled: hasKey, inSheet: true });
  // biome-ignore lint/correctness/useExhaustiveDependencies: another one is opened in its place
  useEffect(() => stopSound, [recording.id]);
  return (
    <div className={cn("flex items-center gap-3 rounded-md bg-hover p-3", className)}>
      <PlayButton recording={recording} />
      <SoundShape recording={recording} className={isLarge ? "h-36 max-md:h-24" : "h-16"} />
      <SoundLength recording={recording} className="text-caption" />
    </div>
  );
}
