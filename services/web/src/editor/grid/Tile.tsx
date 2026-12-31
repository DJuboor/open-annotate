/** One item on the wall: a picture or the first words of a text, with its answer on it. */
import { CornerUpLeft, Maximize2, Sparkles, TriangleAlert } from "lucide-react";
import { memo, type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";
import { TextButton } from "@/ui";
import { isDark } from "../canvas/draw";
import { type Choice, choicesOf } from "../panels/answerKeys";
import type { Question } from "../types";
import { answerOf, isAskedIn, isUnchecked, type Tile } from "./work";

/** The answers in words, in the order of the options. */
export function chosenIn(question: Question, value: unknown): Choice[] {
  const values = Array.isArray(value) ? value : [value];
  return choicesOf(question).filter((c) => values.includes(c.value));
}

const CROPPED = 0.62; // a picture that would lose more than the rest is shown whole

/** An answer, in the color of the class. A suggestion is only outlined until somebody agrees. */
export function AnswerChip({
  choice,
  unchecked,
  children,
}: {
  choice: Choice;
  unchecked?: boolean;
  children?: ReactNode;
}) {
  const color = !unchecked && choice.color;
  return (
    <span
      style={
        color ? { backgroundColor: color, color: isDark(color) ? "white" : "black" } : undefined
      }
      className={cn(
        "flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 font-[580] text-caption",
        unchecked ? "bg-raised/90 text-ink-2" : !color && "bg-ink text-canvas",
      )}
    >
      {unchecked && choice.color && (
        <span
          aria-hidden
          className="size-2.5 shrink-0 rounded-full border-2"
          style={{ borderColor: choice.color }}
        />
      )}
      <span className="truncate">{choice.name}</span>
      {children}
    </span>
  );
}

export const TileView = memo(function TileView({
  tile,
  index,
  question,
  questions,
  current,
  selected,
  ready,
  painting,
  onOpen,
  onDismiss,
}: {
  tile: Tile;
  index: number;
  question: Question;
  /** All of the page. What the others have already stays in sight. */
  questions: Question[];
  current: boolean;
  selected: boolean;
  /** Everything is answered, so the next submit takes it along. */
  ready: boolean;
  /** A click answers it. */
  painting: boolean;
  onOpen: (index: number) => void;
  onDismiss: (id: string) => void;
}) {
  const { task, error, lost } = tile;
  const [isWhole, setWhole] = useState(false);
  const answer = answerOf(tile, question.id);
  const asked = isAskedIn(tile, question);
  const unchecked = isUnchecked(tile, answer);
  const chosen = answer ? chosenIn(question, answer.data.value) : [];
  const said = questions.flatMap((q) => {
    const other = q === question ? undefined : answerOf(tile, q.id);
    return other && !isUnchecked(tile, other) ? chosenIn(q, other.data.value) : [];
  });
  return (
    <div
      data-tile={index}
      data-answered={ready || undefined}
      title={task.item_key}
      className={cn(
        "group @container relative min-h-0 min-w-0 animate-fade select-none overflow-hidden",
        task.preview !== null ? "bg-surface" : "bg-sunken",
        painting ? "cursor-cell" : "cursor-default",
      )}
    >
      {task.preview !== null ? (
        <p
          dir="auto"
          translate="no"
          className="absolute inset-x-0 top-0 bottom-9 overflow-hidden whitespace-pre-line px-3.5 pt-3 text-body [mask-image:linear-gradient(to_top,transparent,black_2.5rem)] [overflow-wrap:anywhere]"
        >
          {task.preview}
          {task.preview.length >= 280 && "…"}
        </p>
      ) : (
        <img
          src={task.thumb_url ?? task.url ?? undefined}
          alt={task.item_key}
          draggable={false}
          decoding="async"
          onLoad={({ currentTarget: img }) => {
            const own = img.naturalWidth / img.naturalHeight;
            const cell = img.clientWidth / (img.clientHeight || 1);
            setWhole(Math.min(own / cell, cell / own) < CROPPED);
          }}
          className={cn(
            "pointer-events-none absolute inset-0 size-full",
            isWhole ? "object-contain" : "object-cover",
            lost && "opacity-40",
          )}
        />
      )}
      {selected && <span aria-hidden className="absolute inset-0 bg-accent/30" />}
      {(current || selected) && (
        <span
          aria-hidden
          className={cn(
            "absolute inset-0 ring-accent ring-inset",
            current ? "ring-4" : "ring-2",
            current && "shadow-[inset_0_0_0_5.5px_var(--surface)]",
          )}
        />
      )}
      <div
        className={cn(
          "absolute inset-x-2 flex flex-wrap gap-1",
          "pointer-fine:pr-8",
          task.preview !== null ? "bottom-2" : "top-2",
        )}
      >
        {task.was_returned && (
          <span className="flex h-6 items-center gap-1 rounded-full bg-need-soft px-2 font-[580] text-caption text-need-ink">
            <CornerUpLeft className="size-3.5" aria-hidden />
            Sent back
          </span>
        )}
        {said.length > 0 && (
          <span className="flex h-6 min-w-0 max-w-full items-center rounded-full bg-raised/90 px-2.5 text-caption text-ink-2">
            <span className="truncate">{said.map((c) => c.name).join(", ")}</span>
          </span>
        )}
        {chosen.map((choice) => (
          <AnswerChip key={String(choice.value)} choice={choice} unchecked={unchecked}>
            {unchecked && (
              <span className="num flex shrink-0 items-center gap-1 font-normal">
                {answer?.confidence != null && (
                  <span className="@max-[11rem]:hidden">{percent(answer.confidence)}</span>
                )}
                <Sparkles className="size-3" aria-label="Suggested, not checked" />
              </span>
            )}
          </AnswerChip>
        ))}
        {!asked && (
          <span className="flex h-6 items-center rounded-full bg-raised/90 px-2.5 text-caption text-ink-3">
            Not asked here
          </span>
        )}
      </div>
      <button
        type="button"
        tabIndex={-1}
        data-open
        aria-label={`Open ${task.item_key} large`}
        onClick={() => onOpen(index)}
        className={cn(
          "absolute right-1.5 hidden size-7 place-items-center rounded-full bg-raised/90 text-ink group-hover:grid pointer-coarse:hidden",
          task.preview !== null ? "bottom-1.5" : "top-1.5",
        )}
      >
        <Maximize2 className="size-3.5" aria-hidden />
      </button>
      {error && (
        <p className="absolute inset-x-0 bottom-0 flex items-start gap-1.5 bg-bad-soft px-2.5 py-1.5 text-bad text-caption">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            {error}{" "}
            {lost && (
              <TextButton data-open onClick={() => onDismiss(task.task_id)}>
                Remove
              </TextButton>
            )}
          </span>
        </p>
      )}
    </div>
  );
});
