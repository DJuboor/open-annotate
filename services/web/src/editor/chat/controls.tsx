/**
 * What people press to answer a question about a chat: a few short answers are one row, others are
 * the same buttons as in every other editor, and what is asked about several responses alike has a
 * box for each of them.
 */
import { Check, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Tooltip } from "@/ui";
import type { Choice } from "../panels/answerKeys";
import { ChoiceButton, type Option } from "../panels/Choices";
import { Faces, namesOf } from "./Faces";
import { type Said, whoSaid } from "./others";

interface Look {
  /** The keys belong to it now, so it shows them. */
  numbered?: boolean;
  /** A model chose it, and nobody has said yet that it is right. */
  suggested?: boolean;
  disabled?: boolean;
  /** What everybody else answered. */
  said?: Said[];
}

/** What an option means, and who chose it. */
const about = (meaning: ReactNode, who: Said[]): ReactNode =>
  who.length && meaning ? (
    <span className="grid gap-1">
      <span>{meaning}</span>
      <span>{namesOf(who)}</span>
    </span>
  ) : (
    meaning || namesOf(who)
  );

/** Short answers next to each other: yes and no, the steps of a scale, or a few words. */
export function Segments({
  choices,
  value,
  onPick,
  labelOf = (c) => c.name,
  numbered,
  suggested,
  disabled,
  said,
  most = 3,
  className,
}: Look & {
  choices: (Choice & { title?: string | null })[];
  value: unknown;
  onPick: (value: Choice["value"] | null) => void;
  labelOf?: (choice: Choice) => ReactNode;
  /** How many faces fit into one of them. */
  most?: number;
  className?: string;
}) {
  return (
    <div className={cn("flex gap-0.5 rounded-sm bg-pressed p-0.5", className)}>
      {choices.map((c) => {
        const pressed = value === c.value;
        const who = whoSaid(said, c.value);
        // Its place stays free, so that nothing moves when the keys come and go.
        const hasKey = numbered !== undefined && c.key && c.key !== c.name;
        return (
          <Tooltip key={c.name} content={about(c.title, who)}>
            <button
              type="button"
              aria-pressed={pressed}
              aria-keyshortcuts={c.key}
              disabled={disabled}
              onClick={() => onPick(pressed ? null : c.value)}
              className={cn(
                "flex min-h-7 min-w-9 flex-auto flex-col items-center justify-center rounded-[8px] px-2 text-center font-[540] leading-tight transition-colors disabled:cursor-default pointer-coarse:min-h-10",
                "enabled:not-aria-pressed:hover:bg-line-2 not-aria-pressed:disabled:text-ink-3",
                "aria-pressed:bg-accent aria-pressed:text-on-accent",
                suggested && "aria-pressed:bg-accent/22 aria-pressed:text-accent-ink",
              )}
            >
              <span className="flex items-center gap-1.5">
                {hasKey && (
                  <span
                    aria-hidden
                    className={cn(
                      "num text-caption opacity-60 pointer-coarse:hidden",
                      !numbered && "invisible w-0 -mr-1.5",
                    )}
                  >
                    {c.key}
                  </span>
                )}
                {labelOf(c)}
              </span>
              {/* As tall where nobody chose it, so that the answers stay on one line. */}
              {said && (
                <span className="mb-0.5 h-4">
                  <Faces of={who} most={most} />
                </span>
              )}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

const BOX =
  "grid size-7 place-items-center rounded-[8px] font-[620] text-caption transition-colors duration-100 pointer-coarse:size-9";
const CHOSEN = {
  sure: "bg-accent text-on-accent",
  suggested: "bg-accent/22 text-accent-ink",
  fault: "bg-bad-fill text-white",
};

/**
 * Whether one of several responses does something: a press says yes, and the next one no. Until
 * then the box is empty, and has the letter that presses it while the keys are here.
 */
export function Tick({
  letter,
  value,
  onPress,
  isAgainst,
  numbered,
  suggested,
  disabled,
  said,
}: Look & {
  letter: string;
  value: unknown;
  onPress: () => void;
  /** Yes is a fault of the response. */
  isAgainst: boolean;
}) {
  const sides = [true, false].map((v) => whoSaid(said, v));
  const differ = sides.every((who) => who.length > 0);
  // Where everybody said what stands here, their faces would say nothing.
  const isShown = (who: Said[], answer: boolean) => who.length > 0 && (differ || answer !== value);
  const names = ["Yes", "No"].flatMap((word, i) =>
    sides[i]!.length ? `${word}: ${namesOf(sides[i]!)}` : [],
  );
  return (
    <Tooltip
      content={
        names.length > 0
          ? names.join(". ")
          : !disabled && `${letter} does this. Press again if it does not.`
      }
      keys={disabled || names.length ? undefined : letter.toLowerCase()}
    >
      <button
        type="button"
        aria-label={`Response ${letter}`}
        aria-pressed={value === undefined ? "mixed" : value === true}
        aria-keyshortcuts={letter.toLowerCase()}
        disabled={disabled}
        onClick={onPress}
        className="group grid w-full content-start justify-items-center gap-1 rounded-sm outline-offset-[-2px] pointer-coarse:min-h-11"
      >
        <span
          aria-hidden
          className={cn(
            BOX,
            value === undefined &&
              "bg-pressed text-ink-2 group-enabled:group-hover:bg-line-2 group-enabled:group-hover:text-ink",
            value === false && (suggested ? CHOSEN.suggested : "bg-pressed text-ink-3"),
            value === true && CHOSEN[suggested ? "suggested" : isAgainst ? "fault" : "sure"],
          )}
        >
          {value === undefined ? (
            <span className={cn(!numbered && "pointer-fine:hidden")}>{letter}</span>
          ) : value ? (
            <Check className="size-4" strokeWidth={3} />
          ) : (
            <X className="size-3.5" strokeWidth={2.5} />
          )}
        </span>
        {sides.map(
          (who, i) =>
            isShown(who, !i) && (
              <span key={i} className="flex h-4 items-center gap-0.5 text-ink-3">
                {differ && (i ? <X className="size-2.5" /> : <Check className="size-2.5" />)}
                <Faces of={who} most={1} />
              </span>
            ),
        )}
      </button>
    </Tooltip>
  );
}

const digitOf = (index: number): number | undefined => (index < 10 ? (index + 1) % 10 : undefined);

/** All options of one question, with what they mean when that is wanted. */
export function Options({
  options,
  chosen,
  onPick,
  meant,
  numbered = false,
  suggested,
  disabled,
  said,
}: Look & {
  options: Option[];
  chosen: string[];
  onPick: (id: string) => void;
  /** Say below each name what it means. */
  meant: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((option, i) => {
        const pressed = chosen.includes(option.id);
        const who = whoSaid(said, option.id);
        return (
          <ChoiceButton
            key={option.id}
            pressed={pressed}
            suggested={suggested}
            disabled={disabled}
            number={digitOf(i)}
            isWaiting={!numbered}
            title={[!meant && option.description, namesOf(who)].filter(Boolean).join(" ") || null}
            onClick={() => onPick(option.id)}
            className={cn("min-h-8", meant && "flex w-full items-baseline")}
          >
            <span className={cn(meant && "min-w-0 flex-1")}>
              {option.name}
              {meant && option.description && (
                <span
                  className={cn(
                    "mt-0.5 block text-pretty font-[450] text-caption",
                    !pressed && "text-ink-2",
                  )}
                >
                  {option.description}
                </span>
              )}
            </span>
            <Faces of={who} />
          </ChoiceButton>
        );
      })}
    </div>
  );
}

/** The boxes of one response at all options, one below the other. */
export function Marks({
  options,
  chosen,
  onPick,
  name,
  numbered,
  suggested,
  disabled,
  said,
}: Look & {
  options: Option[];
  chosen: string[];
  onPick: (id: string) => void;
  /** Whose column it is. */
  name: string;
}) {
  return options.map((option, i) => {
    const pressed = chosen.includes(option.id);
    const who = whoSaid(said, option.id);
    return (
      <Tooltip key={option.id} content={namesOf(who)}>
        <button
          type="button"
          aria-pressed={pressed}
          aria-label={`${option.name}, ${name}`}
          disabled={disabled}
          onClick={() => onPick(option.id)}
          className="group grid min-h-8 place-content-center place-items-center gap-1 rounded-sm outline-offset-[-2px] pointer-coarse:min-h-11"
        >
          <span
            aria-hidden
            className={cn(
              BOX,
              "num",
              pressed
                ? CHOSEN[suggested ? "suggested" : "sure"]
                : "bg-pressed text-ink-3 group-enabled:group-hover:bg-line-2",
            )}
          >
            {pressed ? (
              <Check className="size-4" strokeWidth={3} />
            ) : (
              numbered && <span className="pointer-coarse:hidden">{digitOf(i)}</span>
            )}
          </span>
          <Faces of={who} most={3} />
        </button>
      </Tooltip>
    );
  });
}
