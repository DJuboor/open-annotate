/** What stands on the cards of a wall: words to read or a sound to play, and what people said. */
import { cn } from "@/lib/cn";
import { useProject } from "@/shell/project";
import {
  PlayButton,
  SoundLength,
  SoundShape,
  SoundWave,
  StateGlyph,
  StateLabel,
  Swatch,
} from "@/ui";
import { isNamed, nameOf, quoted } from "../datasets/words";
import type { MapItem } from "./data";

/** An item of a project or of a dataset. */
export type CardItem = Omit<MapItem, "n" | "task"> & { task?: MapItem["task"] };

/** What people said about a task in one line, or how far it is while nobody has said anything. */
export function SaidOf({
  task,
  className,
}: {
  task: NonNullable<CardItem["task"]>;
  className?: string;
}) {
  const { questions } = useProject().label_schema;
  const final = task.said.filter((s) => s.is_final);
  const all = final.length ? final : task.said;
  // Of several questions the first one is answered here. All of them would be a row of loose words.
  const given = questions?.filter((q) => all.some((s) => s.question_id === q.id)) ?? [];
  const first = given.find((q) => q.type.endsWith("select")) ?? given[0];
  const target = all.find((s) => s.question_id === first?.id)?.target;
  const said = all.filter((s) => !first || (s.question_id === first.id && s.target === target));
  if (!said.length) {
    return <StateLabel state={task.state} className={cn("text-caption text-ink-3", className)} />;
  }
  // "Yes" or "2" says something only together with its question.
  const asks = first && ["boolean", "number", "rating"].includes(first.type);
  const differs = task.disputed && !final.length;
  return (
    <span
      title={[first?.title, said.map((s) => s.text).join(", ")].filter(Boolean).join(" ")}
      className={cn("flex min-w-0 items-center gap-2.5 text-small", className)}
    >
      {/* What does not fit into the line goes to the next, which nobody sees. */}
      <span className="flex h-5 min-w-0 flex-1 flex-wrap items-center gap-x-3 overflow-hidden leading-5">
        {asks && <span className="max-w-3/5 truncate text-ink-3">{first.title}</span>}
        {said.map((s, i) => (
          <span key={i} className="flex max-w-full items-center gap-1.5">
            {s.color && <Swatch color={s.color} />}
            <span className="truncate font-[560]">{s.text}</span>
            {differs && <span className="num text-ink-3">{s.count}</span>}
          </span>
        ))}
      </span>
      {task.state !== "done" && <StateGlyph state={task.state} className="shrink-0" />}
    </span>
  );
}

/** The API cuts a text here, in the middle of a word. */
const CUT = 280;

/** Marks for bold words, headings and code only get in the way of a few lines. */
function plain(text: string): string {
  const whole = text.length < CUT ? text : `${text.slice(0, text.lastIndexOf(" ")).trimEnd()} …`;
  return whole
    .replace(/\s*\n\s*/g, "\n")
    .replace(/```\w*\n?|\*\*|^#+ |`/gm, "")
    .trim();
}

/** The beginning of a text, or a question and how its answer begins. */
export function Words({ item }: { item: CardItem }) {
  const name = isNamed(item.key) && nameOf(item);
  return (
    <span className="flex h-full flex-col p-3.5 text-left [overflow-wrap:anywhere]">
      {item.modality === "chat" ? (
        <>
          <span className="ml-auto max-w-[92%] rounded-lg rounded-br-xs bg-accent-soft px-3 py-2 text-small">
            <span dir="auto" className="line-clamp-4 whitespace-pre-line">
              {plain(item.preview ?? "")}
            </span>
          </span>
          {item.reply && (
            <span dir="auto" className="mt-2.5 line-clamp-5 text-ink-2 text-small">
              {plain(item.reply)}
            </span>
          )}
        </>
      ) : (
        <span dir="auto" className="line-clamp-8 whitespace-pre-line text-body leading-[1.5]">
          {plain(item.preview ?? "")}
        </span>
      )}
      {(item.task || name) && (
        <span className="mt-auto flex items-center gap-3 pt-3">
          {item.task && <SaidOf task={item.task} className="min-w-0 flex-1" />}
          {name && (
            <span className={cn("truncate text-caption text-ink-3", item.task && "max-w-2/5")}>
              {name}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

/** A recording in a list: a button to play it, and how the speech in it begins, or its shape. */
export function SoundLine({
  item,
  onOpen,
  className,
}: {
  item: Pick<
    CardItem,
    "id" | "key" | "modality" | "preview" | "speech" | "sound_url" | "thumb_url"
  >;
  onOpen: () => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "relative flex min-h-11 items-center gap-2.5 rounded-sm px-1 py-1 hover:bg-hover",
        className,
      )}
    >
      <PlayButton recording={item} className="z-1 size-8 pointer-coarse:size-11" />
      <button
        type="button"
        title={item.key}
        onClick={onOpen}
        className="min-w-0 flex-1 text-left text-small after:absolute after:inset-0 after:rounded-sm"
      >
        {item.speech ? (
          <span className="line-clamp-2 leading-snug">{quoted(item.speech)}</span>
        ) : (
          <SoundWave recording={item} className="h-6" />
        )}
        <span className="block truncate text-caption text-ink-3">{nameOf(item)}</span>
      </button>
    </div>
  );
}

/** A recording with a button to play it. The rest of the card opens it. */
export function Sound({
  item,
  height,
  onPlay,
}: {
  item: CardItem;
  /** Of its shape, in pixels. */
  height: number;
  onPlay?: () => void;
}) {
  return (
    <span className="flex h-full flex-col p-3">
      <span className="relative z-1 flex items-center gap-3" style={{ height }}>
        <PlayButton recording={item} onPlay={onPlay} />
        {item.speech ? (
          <span className="line-clamp-2 min-w-0 flex-1 text-pretty text-body leading-snug">
            {quoted(item.speech)}
          </span>
        ) : (
          <SoundShape recording={item} onPlay={onPlay} className="h-full" />
        )}
      </span>
      <span className="mt-1 flex h-6 items-center gap-3">
        <span className="min-w-0 flex-1 truncate font-[560] text-small">{nameOf(item)}</span>
        <SoundLength recording={item} className="text-caption" />
      </span>
      {item.task && (
        <span className="flex h-6 items-center">
          <SaidOf task={item.task} className="w-full" />
        </span>
      )}
    </span>
  );
}
