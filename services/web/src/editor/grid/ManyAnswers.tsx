/**
 * The answers below the wall when there are more than digits can choose: all of them in sight, and
 * found by typing. On a phone they open as a sheet, because a row of thirty is no place to search.
 */
import { Search, X } from "lucide-react";
import { Fragment, useState } from "react";
import { cn } from "@/lib/cn";
import { Dialog, Kbd, Tooltip } from "@/ui";
import { Choices, useFinding } from "../panels/Choices";
import type { Question } from "../types";

export function ManyAnswers({
  question,
  held,
  disabled,
  onChoose,
  children,
}: {
  question: Question;
  /** What the open item has, or the answer that is in hand. */
  held: readonly unknown[];
  disabled: boolean;
  /** typed: with the keyboard, which answers what is selected; a click takes it in hand. */
  onChoose: (id: string, typed: boolean) => void;
  /** Stands at the end of the line with the field. */
  children?: React.ReactNode;
}) {
  const options = question.options ?? [];
  const { field, words, write, found, at, onKeyDown } = useFinding(
    options,
    (id) => onChoose(id, true),
    !disabled,
  );
  const best = found?.[at];
  const apart = question.type === "multiselect" ? options.filter((o) => o.alone) : [];
  return (
    <>
      <div className="flex items-center gap-4">
        <div className="relative w-80 shrink-0">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3"
          />
          <input
            ref={field}
            role="combobox"
            aria-label={`Find an answer to ${question.title}`}
            aria-expanded={!!found}
            aria-controls="many-answers"
            autoComplete="off"
            spellCheck={false}
            placeholder="Type a name or a meaning"
            disabled={disabled}
            value={words}
            onChange={(e) => write(e.target.value)}
            onKeyDown={onKeyDown}
            className="h-9 w-full rounded-[11px] border border-line bg-field pr-3 pl-9 outline-none transition-[background-color,border-color] placeholder:text-ink-3 focus:border-accent focus:bg-surface focus:outline-3 focus:outline-accent/20"
          />
        </div>
        <p aria-live="polite" className="line-clamp-2 min-w-0 flex-1 text-pretty text-ink-2">
          {best ? (
            <>
              <Kbd keys="enter" /> <strong className="ml-1 font-[600] text-ink">{best.name}</strong>{" "}
              {best.description}
            </>
          ) : found ? (
            `Nothing is called “${words.trim()}” or means that.`
          ) : (
            <>
              <strong className="font-[600] text-ink">{question.title}</strong> {question.help}
            </>
          )}
        </p>
        {children}
      </div>
      <div
        id="many-answers"
        role="group"
        aria-label={question.title}
        className="mt-2 flex max-h-28 flex-wrap gap-1 overflow-y-auto"
      >
        {[...options.filter((o) => !apart.includes(o)), ...apart].map((option) => {
          const isHeld = held.includes(option.id);
          const isBest = option.id === best?.id;
          return (
            <Fragment key={option.id}>
              {option === apart[0] && (
                <span className="self-center px-1.5 text-caption text-ink-3">or only</span>
              )}
              <Tooltip side="top" content={found ? null : option.description}>
                <button
                  ref={
                    isBest ? (button) => button?.scrollIntoView({ block: "nearest" }) : undefined
                  }
                  type="button"
                  disabled={disabled}
                  aria-pressed={isHeld}
                  onClick={(e) => {
                    write("");
                    onChoose(option.id, false);
                    if (e.detail) e.currentTarget.blur(); // the keys are for the wall again
                  }}
                  className={cn(
                    "flex h-8 items-center gap-1.5 rounded-sm px-2.5 font-[540] transition-colors",
                    isHeld ? "bg-accent text-on-accent" : "bg-surface hover:bg-pressed",
                    // Nothing moves while somebody types: what does not fit only steps back.
                    found && !found.some((o) => o.id === option.id) && "opacity-30",
                    isBest && "outline-2 outline-accent -outline-offset-2",
                  )}
                >
                  {option.name}
                </button>
              </Tooltip>
            </Fragment>
          );
        })}
      </div>
    </>
  );
}

/** The button on a phone that opens all answers, and shows the one in hand. */
export function AnswerSheet({
  question,
  held,
  several,
  disabled,
  onChoose,
}: {
  question: Question;
  held: readonly string[];
  /** For one open item, which can have several. */
  several: boolean;
  disabled: boolean;
  /** null puts the answer in hand away. */
  onChoose: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const options = question.options ?? [];
  const names = options.filter((o) => held.includes(o.id)).map((o) => o.name);
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className={cn(
          "flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-md px-4 text-left font-[560]",
          names.length ? "bg-accent text-on-accent" : "bg-surface",
        )}
      >
        {!names.length && <Search aria-hidden className="size-4 shrink-0 text-ink-3" />}
        <span className="truncate">
          {names.join(", ") || `Choose one of ${options.length} answers`}
        </span>
      </button>
      {names.length > 0 && (
        <button
          type="button"
          aria-label="Put this answer away"
          onClick={() => onChoose(null)}
          className="grid size-11 shrink-0 place-items-center rounded-md bg-surface text-ink-2"
        >
          <X aria-hidden className="size-4" />
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen} title={question.title}>
        <Choices
          aria-label={question.title}
          options={options}
          chosen={[...held]}
          several={several}
          active
          onPick={(id) => {
            onChoose(id);
            if (!several) setOpen(false);
          }}
        />
      </Dialog>
    </>
  );
}
