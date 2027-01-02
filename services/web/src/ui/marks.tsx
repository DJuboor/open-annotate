/** Small signs that mean the same thing everywhere: classes, states, people, keys. */
import {
  Activity,
  AudioLines,
  Box,
  Database,
  FileText,
  Film,
  Image as ImageIcon,
  Layers,
  type LucideIcon,
  MessagesSquare,
  Type,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { ago, dateTime, initials, percent } from "@/lib/format";
import { keyCaps } from "@/lib/shortcuts";

/** The keys of a shortcut, written the way the keyboard shows them. */
export function Kbd({
  keys,
  inverted,
  className,
}: {
  keys: string;
  inverted?: boolean;
  className?: string;
}) {
  return (
    <kbd className={cn("inline-flex shrink-0 gap-0.5 font-sans", className)}>
      {keyCaps(keys).map((cap, i) => (
        <span
          key={i}
          className={cn(
            "inline-grid h-4.5 min-w-4.5 place-items-center rounded-xs px-1 font-[560] text-micro",
            inverted ? "bg-canvas/16" : "bg-pressed text-ink-3",
          )}
        >
          {cap}
        </span>
      ))}
    </kbd>
  );
}

/** The color of a class. The same square stands for it in lists, charts and on the canvas. */
export function Swatch({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2.5 shrink-0 rounded-[4px]", className)}
      style={{ background: color }}
    />
  );
}

/** Black or white, whichever is easier to read on a color. */
export function inkOn(color: string): string {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? "#10181d" : "#fff";
}

export function ClassName({ name, color }: { name: string; color?: string | null }) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-2">
      <Swatch color={color ?? "var(--ink-4)"} />
      <span className="truncate">{name}</span>
    </span>
  );
}

const TONES = {
  neutral: "bg-pressed text-ink-2",
  accent: "bg-accent-soft text-accent-ink",
  good: "bg-good-soft text-good",
  warn: "bg-warn-soft text-warn",
  bad: "bg-bad-soft text-bad",
  need: "bg-need-soft text-need-ink",
};
export type Tone = keyof typeof TONES;

export function Badge({
  tone = "neutral",
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5.5 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] px-2 font-[560] text-caption",
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

// --- States of work --------------------------------------------------------------------------

export type TaskState = Schemas["TaskState"];

export const STATE_NAMES: Record<TaskState, string> = {
  todo: "To label",
  review: "In review",
  done: "Done",
  skipped: "Skipped",
};

/** An empty ring, half full, full: how far the work on a task is, also without color vision. */
export function StateGlyph({ state, className }: { state: TaskState; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn(
        "size-4 shrink-0",
        state === "review" || state === "done" ? "text-accent" : "text-ink-4",
        className,
      )}
    >
      {state === "done" ? (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path
            d="m5 8.3 2.1 2 4-4.4"
            stroke="var(--on-accent)"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <circle
          cx="8"
          cy="8"
          r="6.1"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeDasharray={state === "skipped" ? "2.4 2.4" : undefined}
        />
      )}
      {state === "review" && <path d="M8 4.4a3.6 3.6 0 0 1 0 7.2Z" fill="currentColor" />}
    </svg>
  );
}

export function StateLabel({ state, className }: { state: TaskState; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 whitespace-nowrap", className)}>
      <StateGlyph state={state} />
      {STATE_NAMES[state]}
    </span>
  );
}

/** How far a project is: strong is done, pale waits for review, empty is still to label. */
export function StateBar({
  progress,
  className,
}: {
  progress: { total: number; done: number; review: number; skipped: number };
  className?: string;
}) {
  const { total, done, review, skipped } = progress;
  const parts = [
    { share: done, look: "bg-accent" },
    { share: review, look: "bg-accent/40" },
    { share: skipped, look: "bg-line-2" },
  ];
  return (
    <div
      role="img"
      aria-label={`${percent(total ? done / total : 0)} done, ${percent(total ? review / total : 0)} in review`}
      className={cn("flex h-2 gap-0.5 overflow-hidden rounded-full bg-pressed", className)}
    >
      {parts.map(({ share, look }) => (
        <span
          key={look}
          className={cn("rounded-full transition-[width] duration-500", look, !share && "hidden")}
          style={{ width: `${total ? (share / total) * 100 : 0}%` }}
        />
      ))}
    </div>
  );
}

/** A share between 0 and 1 as a short bar, for comparing rows of a table. */
export function Meter({ value, className }: { value: number; className?: string }) {
  return (
    <span
      className={cn("inline-block h-1.5 w-16 overflow-hidden rounded-full bg-pressed", className)}
    >
      <span
        className="block h-full rounded-full bg-accent"
        style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }}
      />
    </span>
  );
}

// --- People and time -------------------------------------------------------------------------

const AVATARS = {
  xs: "size-4 text-[0.5rem]",
  sm: "size-5.5 text-[0.59375rem]",
  md: "size-7.5 text-micro",
  lg: "size-10 text-small",
};

/** Everybody has a tint of their own, always the same one, so faces in a list tell apart. */
const tintOf = (name: string) =>
  [...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 360, 7);

/** Says of somebody without an account who they are. */
export const ONLY_A_NAME = "Without an account. The name came with imported labels";

/** isOnlyName is for somebody without an account: a dashed ring instead of a tint. */
export function Avatar({
  name,
  size = "md",
  isOnlyName = false,
}: {
  name: string;
  size?: keyof typeof AVATARS;
  isOnlyName?: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid shrink-0 select-none place-items-center rounded-full font-[660]",
        isOnlyName
          ? "border border-ink-4 border-dashed bg-canvas text-ink-2"
          : "bg-[oklch(0.89_0.055_var(--tint))] text-[oklch(0.36_0.08_var(--tint))] dark:bg-[oklch(0.4_0.06_var(--tint))] dark:text-[oklch(0.93_0.05_var(--tint))]",
        AVATARS[size],
      )}
      style={{ "--tint": tintOf(name) } as CSSProperties}
    >
      {initials(name)}
    </span>
  );
}

export function Person({
  user,
  size = "sm",
}: {
  user: { name: string; email?: string; has_account?: boolean } | null | undefined;
  size?: "sm" | "md";
}) {
  if (!user) return <span className="text-ink-3">Nobody</span>;
  const isOnlyName = user.has_account === false;
  return (
    <span
      className="inline-flex min-w-0 max-w-full items-center gap-2"
      title={isOnlyName ? ONLY_A_NAME : user.email}
    >
      <Avatar name={user.name} size={size} isOnlyName={isOnlyName} />
      <span className="truncate">{user.name}</span>
    </span>
  );
}

/** "5 min. ago", kept up to date, with the exact time on hover. */
export function Ago({ value }: { value: string | null | undefined }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!value) return <span className="text-ink-3">Never</span>;
  return (
    <time dateTime={value} title={dateTime(value)} className="whitespace-nowrap">
      {ago(value, now)}
    </time>
  );
}

// --- Kinds of data ---------------------------------------------------------------------------

export type Modality = Schemas["Modality"];

export const MODALITIES: Record<Modality, { name: string; icon: LucideIcon }> = {
  image: { name: "Images", icon: ImageIcon },
  video: { name: "Video", icon: Film },
  audio: { name: "Audio", icon: AudioLines },
  text: { name: "Text", icon: Type },
  document: { name: "Documents", icon: FileText },
  chat: { name: "Chats and traces", icon: MessagesSquare },
  pointcloud: { name: "Point clouds", icon: Box },
  series: { name: "Time series", icon: Activity },
  volume: { name: "Medical images", icon: Layers },
};

/** What an item looks like: a link to its picture, or how its text begins. */
export type ItemLook = Schemas["Look"];

/** A picture of an item: its thumbnail, the beginning of its text, or a sign for its kind. */
export function Thumb({
  item,
  className,
}: {
  item: Pick<ItemLook, "modality"> & Partial<ItemLook>;
  className?: string;
}) {
  return (
    <span
      className={cn("relative block shrink-0 overflow-hidden rounded-[9px] bg-pressed", className)}
    >
      <Picture look={item} />
    </span>
  );
}

/** Fills its box with an item. Sizes of letters follow the width of the box. */
function Picture({
  look,
  className,
}: {
  look: Pick<ItemLook, "modality"> & Partial<ItemLook>;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  const { icon: Icon } = MODALITIES[look.modality];
  const sound = look.modality === "audio";
  if (look.thumb_url && !broken) {
    return (
      <img
        src={look.thumb_url}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setBroken(true)}
        className={cn(
          "size-full min-h-0 min-w-0",
          "object-cover",
          sound ? "bg-accent-soft py-[6%]" : "bg-pressed",
          className,
        )}
      />
    );
  }
  if (look.preview) {
    const chat = look.modality === "chat";
    // A few words fill the box, and of a long text as much as possible is there.
    const letters = [9, 7.4, 6.2, 5.4][
      [36, 90, 160].filter((n) => look.preview!.length > n).length
    ];
    return (
      <span
        className={cn(
          "@container relative block size-full min-h-0 min-w-0 overflow-hidden [overflow-wrap:anywhere]",
          chat ? "bg-accent-soft" : "bg-raised",
          className,
        )}
      >
        {/* In a small box nobody can read words, so the sign of the kind stands there. */}
        <span
          className={cn(
            "grid size-full place-items-center @min-[5rem]:hidden",
            chat ? "text-accent-ink" : "text-ink-3",
          )}
        >
          <Icon className="size-[42%] max-h-7 max-w-7" strokeWidth={1.75} aria-hidden />
        </span>
        {chat ? (
          <span className="grid h-full items-center p-[5cqw] text-[clamp(0.4375rem,5.2cqw,1.0625rem)] leading-[1.42] @max-[5rem]:hidden">
            <span className="ml-auto w-fit max-w-[88%] rounded-[1.15em] rounded-br-[0.3em] bg-raised px-[0.95em] py-[0.7em] shadow-card">
              <span dir="auto" className="line-clamp-4">
                {look.preview}
              </span>
            </span>
          </span>
        ) : (
          <span
            dir="auto"
            className="block h-full px-[7cqw] pt-[6cqw] text-start font-[540] text-ink-2 leading-[1.5] [mask-image:linear-gradient(#000_45%,transparent_96%)] @max-[5rem]:hidden"
            style={{ fontSize: `clamp(0.4375rem, ${letters}cqw, 1.25rem)` }}
          >
            {look.preview}
          </span>
        )}
      </span>
    );
  }
  return (
    <span className={cn("grid size-full place-items-center text-ink-4", className)}>
      <Icon
        className="size-[34%] max-h-8 min-h-3.5 min-w-3.5 max-w-8"
        strokeWidth={1.5}
        aria-hidden
      />
    </span>
  );
}

const FRAME =
  "relative block shrink-0 overflow-hidden after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:inset-ring after:inset-ring-line";

/** How several chats begin, one message below the other as if they were just coming in. */
function Messages({ looks }: { looks: ItemLook[] }) {
  return (
    <span className="@container block size-full overflow-hidden bg-accent-soft">
      <span className="grid h-full content-center gap-[0.75em] px-[4cqw] text-[clamp(0.5rem,3.4cqw,0.9375rem)] leading-[1.42] [mask-image:linear-gradient(transparent,#000_22%,#000_78%,transparent)]">
        {looks.map((look, i) => (
          <span
            key={`${i} ${look.preview}`}
            className="ml-auto w-fit max-w-[66%] rounded-[1.15em] rounded-br-[0.3em] bg-raised px-[0.95em] py-[0.6em] shadow-card odd:mr-[16cqw]"
          >
            <span dir="auto" className="line-clamp-2">
              {look.preview}
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * What a project, a dataset or a queue is about, shown with its own items, the first one large.
 * The caller gives it a size.
 */
export function Cover({
  looks,
  modality,
  room = 3,
  className,
  style,
}: {
  looks: ItemLook[];
  /** The kind of data, as long as there is nothing to show. */
  modality?: Modality;
  /** How many pictures fit: one where it is small, five where it is wide. */
  room?: 1 | 3 | 5;
  className?: string;
  style?: CSSProperties;
}) {
  // Two recordings lie below each other, as each is wide and low.
  const isSound = looks[0]?.modality === "audio";
  const most = isSound ? Math.min(room, 2) : room;
  // Four pictures leave a hole in every arrangement but the one for three.
  const shown = looks.slice(0, looks.length === 4 && most > 3 ? 3 : most);
  const Icon = modality ? MODALITIES[modality].icon : Database;
  if (shown.length > 1 && shown.every((l) => l.modality === "chat" && !l.thumb_url))
    return (
      <span style={style} className={cn(FRAME, className)}>
        <Messages looks={looks} />
      </span>
    );
  return (
    <span
      style={style}
      className={cn(
        FRAME,
        shown.length > 1 && "grid gap-0.5",
        shown.length === 2 && (isSound ? "grid-rows-2" : "grid-cols-2"),
        shown.length === 3 && "grid-cols-[2fr_1fr] grid-rows-2",
        shown.length === 5 && "grid-cols-[2fr_1fr_1fr] grid-rows-2",
        className,
      )}
    >
      {shown.map((look, i) => (
        <Picture
          key={look.thumb_url ?? i}
          look={look}
          className={shown.length > 2 && i === 0 ? "row-span-2" : undefined}
        />
      ))}
      {!shown.length && (
        <span className="grid size-full place-items-center bg-accent-soft text-accent-ink">
          <Icon className="size-[42%] max-h-9 max-w-9" aria-hidden />
        </span>
      )}
    </span>
  );
}

// --- The mark --------------------------------------------------------------------------------

/** A bounding box that is left open, and in the corner the point that needs somebody to look. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={cn("size-6", className)}>
      <path
        d="M13 4H7.5A3.5 3.5 0 0 0 4 7.5v9A3.5 3.5 0 0 0 7.5 20h9a3.5 3.5 0 0 0 3.5-3.5V11"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <circle cx="19" cy="5" r="3" fill="var(--need)" />
    </svg>
  );
}
