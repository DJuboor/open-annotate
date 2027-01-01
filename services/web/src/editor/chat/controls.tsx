/**
 * What people press to answer a question about a chat. Each question has one control instead of
 * loose buttons: a few short answers are a row, longer ones a list, and the same answers about
 * several responses are a table with a column for each of them.
 */
import { Check, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Tooltip } from "@/ui";
import type { Choice } from "../panels/answerKeys";
import type { Option } from "../panels/Choices";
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

const FRAME = "rounded-[10px] border border-line-2 bg-surface";
const PRESS =
  "transition-colors outline-offset-[-2px] enabled:not-aria-pressed:hover:bg-hover disabled:cursor-default not-aria-pressed:disabled:text-ink-3";
const SUGGESTED =
  "aria-pressed:bg-accent-soft aria-pressed:text-accent-ink aria-pressed:shadow-[inset_0_0_0_1.5px_var(--accent)]";

/** The key of an answer, small in its corner, so that nothing moves when it comes and goes. */
const Corner = ({ children }: { children: ReactNode }) => (
  <span
    aria-hidden
    className="num absolute top-0.5 left-1.5 text-[0.625rem] leading-3 opacity-60 pointer-coarse:hidden"
  >
    {children}
  </span>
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
    <div className={cn(FRAME, "flex", className)}>
      {choices.map((c) => {
        const pressed = value === c.value;
        const who = whoSaid(said, c.value);
        return (
          <Tooltip key={c.name} content={about(c.title, who)}>
            <button
              type="button"
              aria-pressed={pressed}
              aria-keyshortcuts={c.key}
              disabled={disabled}
              onClick={() => onPick(pressed ? null : c.value)}
              className={cn(
                PRESS,
                "relative flex min-h-8 min-w-0 flex-auto flex-col items-center justify-center not-first:border-line-2 not-first:border-l px-2 py-1 text-center font-[540] leading-tight first:rounded-l-[9px] last:rounded-r-[9px] pointer-coarse:min-h-11",
                "aria-pressed:bg-accent aria-pressed:text-on-accent",
                suggested && SUGGESTED,
              )}
            >
              {numbered && c.key && c.key !== c.name && <Corner>{c.key}</Corner>}
              {labelOf(c)}
              {/* As tall where nobody chose it, so that the answers stay on one line. */}
              {said && (
                <span className="mt-1 h-4">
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

/**
 * Whether one of several responses does something: a press says yes, and the next one no. Until
 * then it shows the letter of the response, which is its key as well.
 */
export function Tick({
  letter,
  value,
  onPress,
  isAgainst,
  suggested,
  disabled,
  said,
}: Omit<Look, "numbered"> & {
  letter: string;
  value: unknown;
  onPress: () => void;
  /** Yes is a fault of the response. */
  isAgainst: boolean;
}) {
  const sides = [true, false].map((v) => whoSaid(said, v));
  const differ = sides.every((who) => who.length > 0);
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
            "grid size-7 place-items-center rounded-[8px] font-[620] text-caption transition-colors duration-100 pointer-coarse:size-9",
            value === undefined &&
              "text-ink-2 shadow-[inset_0_0_0_1.5px_var(--line-2)] group-enabled:group-hover:bg-hover",
            value === false && "bg-pressed text-ink-3",
            value === true && (isAgainst ? "bg-bad-fill text-white" : "bg-accent text-on-accent"),
            suggested && "bg-accent-soft text-accent-ink shadow-[inset_0_0_0_1.5px_var(--accent)]",
          )}
        >
          {value === undefined ? (
            letter
          ) : value ? (
            <Check className="size-4" strokeWidth={3} />
          ) : (
            <X className="size-3.5" strokeWidth={2.5} />
          )}
        </span>
        {sides.map(
          (who, i) =>
            who.length > 0 && (
              <span key={i} className="flex h-4 items-center gap-0.5 text-ink-3">
                {differ && (i ? <X className="size-2.5" /> : <Check className="size-2.5" />)}
                <Faces of={who} most={differ ? 1 : 2} />
              </span>
            ),
        )}
      </button>
    </Tooltip>
  );
}

/** What stands in front of an option: whether it is chosen, and until then the key for it. */
function Mark({ pressed, several, digit }: { pressed: boolean; several: boolean; digit?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "num grid size-4.5 shrink-0 place-items-center text-[0.65625rem] leading-none",
        several ? "rounded-[5px]" : "rounded-full",
        pressed
          ? "bg-accent text-on-accent"
          : "text-ink-3 shadow-[inset_0_0_0_1.5px_var(--line-2)]",
      )}
    >
      {pressed ? (
        <Check className="size-3" strokeWidth={3} />
      ) : (
        <span className="pointer-coarse:hidden">{digit}</span>
      )}
    </span>
  );
}

const digitOf = (index: number): string | undefined =>
  index < 10 ? String((index + 1) % 10) : undefined;

/** Two columns of names, unless one of them is too long for that. */
const SHORT = 19;
/** In a long list names may take two lines, because all of it has to be seen at once. */
const LONG_LIST = 5;
const TWO_LINES = 48;

/** All options of one question below each other, with what they mean when that is wanted. */
export function Options({
  options,
  several,
  chosen,
  onPick,
  meant,
  numbered,
  suggested,
  disabled,
  said,
}: Look & {
  options: Option[];
  several: boolean;
  chosen: string[];
  onPick: (id: string) => void;
  /** Say below each name what it means. */
  meant: boolean;
}) {
  const most = options.length > LONG_LIST ? TWO_LINES : SHORT;
  const isPaired = !meant && options.length > 3 && options.every((o) => o.name.length <= most);
  return (
    <div
      className={cn(
        FRAME,
        "grid gap-px overflow-clip bg-line",
        isPaired && "grid-cols-2 [&>:last-child:nth-child(odd)]:col-span-2",
      )}
    >
      {options.map((option, i) => {
        const pressed = chosen.includes(option.id);
        const who = whoSaid(said, option.id);
        return (
          <Tooltip key={option.id} content={about(meant ? null : option.description, who)}>
            <button
              type="button"
              aria-pressed={pressed}
              disabled={disabled}
              onClick={() => onPick(option.id)}
              className={cn(
                PRESS,
                "flex min-h-8.5 min-w-0 items-start gap-2.5 bg-surface bg-clip-padding px-2.5 py-1.75 text-left font-[540] leading-5 enabled:not-aria-pressed:hover:bg-canvas pointer-coarse:min-h-11 pointer-coarse:items-center",
                "aria-pressed:bg-accent-soft aria-pressed:text-accent-ink",
                suggested && "aria-pressed:shadow-[inset_0_0_0_1.5px_var(--accent)]",
              )}
            >
              <span className="grid h-5 place-items-center">
                <Mark
                  pressed={pressed && !suggested}
                  several={several}
                  digit={numbered ? digitOf(i) : undefined}
                />
              </span>
              <span className="min-w-0 flex-1 text-pretty">
                {option.name}
                {meant && option.description && (
                  <span
                    className={cn(
                      "block text-pretty font-[450] text-caption",
                      !pressed && "text-ink-2",
                    )}
                  >
                    {option.description}
                  </span>
                )}
              </span>
              <Faces of={who} className="h-5" />
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** The marks of one response in the table of options, one below the other. */
export function Marks({
  options,
  several,
  chosen,
  onPick,
  name,
  numbered,
  suggested,
  disabled,
  said,
}: Look & {
  options: Option[];
  several: boolean;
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
          className={cn(
            PRESS,
            "grid min-h-7.5 place-content-center place-items-center gap-1 border-line border-t pointer-coarse:min-h-11",
            who.length > 0 && "py-1",
            suggested && pressed && "bg-accent-soft",
          )}
        >
          <Mark pressed={pressed} several={several} digit={numbered ? digitOf(i) : undefined} />
          <Faces of={who} most={3} />
        </button>
      </Tooltip>
    );
  });
}
