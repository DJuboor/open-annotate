/**
 * Making something in a few steps: one large question at a time, what comes of it beside, and the
 * button that goes on always in view. On a phone the preview opens from below.
 */
import { Check, ChevronLeft, Eye } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { Button, Dialog, Heading, Info, useTitle } from "@/ui";

const WIDE = "(min-width: 1024px)";

export function StepPage({
  title,
  back,
  actions,
  steps,
  at = 0,
  onStep,
  question,
  about,
  description,
  children,
  preview,
  previewTitle = "What people will see",
  note,
  buttons,
}: {
  /** What the browser tab says. */
  title: string;
  back: { to: string; label: string };
  actions?: ReactNode;
  /** Names of the steps. Without them there is only one. */
  steps?: string[];
  at?: number;
  onStep?: (step: number) => void;
  question: string;
  /** Explains the question to whoever points at the sign after it. */
  about?: ReactNode;
  /** How things stand. Everybody sees it. */
  description?: ReactNode;
  children?: ReactNode;
  /** What will come of it. */
  preview?: ReactNode;
  previewTitle?: string;
  /** What stands above the buttons: what is chosen, or what is missing. */
  note?: ReactNode;
  /** At the lower edge, always in view. A short question has its button right below instead. */
  buttons?: ReactNode;
}) {
  useTitle(title);
  const isWide = useMedia(WIDE);
  const [looking, setLooking] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another question starts at its top
  useEffect(() => {
    top.current?.scrollIntoView({ block: "end" });
  }, [at, question]);
  return (
    <div
      className={cn(
        "min-h-full lg:grid lg:h-full",
        preview ? "lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" : "lg:grid-cols-1",
      )}
    >
      <div className="flex min-h-0 min-w-0 flex-col">
        <div className="min-h-0 flex-1 lg:overflow-y-auto">
          <div
            className={cn(
              "px-4 pt-3 pb-8 max-lg:pb-28 sm:px-8 sm:pt-6 lg:px-10",
              !preview && "mx-auto max-w-4xl",
            )}
          >
            <div ref={top} />
            <header className="flex min-h-9 flex-wrap items-center justify-between gap-x-4">
              <Link
                to={back.to}
                viewTransition
                className="-ml-1.5 inline-flex h-8 items-center gap-1 rounded-sm pr-2 pl-1 font-[540] text-ink-3 text-small transition-colors hover:text-ink pointer-coarse:h-11"
              >
                <ChevronLeft className="size-4" aria-hidden />
                {back.label}
              </Link>
              {actions}
            </header>
            {steps && <Steps names={steps} at={at} onStep={onStep} />}
            <div key={question} className="animate-rise">
              <div className="mt-5 flex items-center gap-2 sm:mt-7">
                <Heading className="text-balance font-[640] text-title max-sm:text-[1.625rem] xl:text-display">
                  {question}
                </Heading>
                <Info>{about}</Info>
              </div>
              {description && (
                <p className="mt-2.5 max-w-[58ch] text-pretty text-body text-ink-2">
                  {description}
                </p>
              )}
              <div className="mt-6 sm:mt-7">{children}</div>
            </div>
          </div>
        </div>
        {buttons && (
          // In a low window it stands at the end of the page, because it would hide half of that.
          <footer className="z-10 border-line max-lg:fixed max-lg:[@media(max-height:30rem)]:static max-lg:inset-x-0 max-lg:bottom-0 max-lg:bg-canvas max-lg:px-3 max-lg:pt-2 max-md:pb-[calc(4.75rem+max(env(safe-area-inset-bottom),0.75rem))] md:max-lg:left-21 md:max-lg:pb-5 lg:border-t lg:py-4">
            <div
              className={cn(
                "flex items-center gap-x-4 gap-y-2 max-xl:flex-wrap lg:px-10",
                !preview && "mx-auto max-w-4xl",
              )}
            >
              <div className="min-w-0 flex-1 text-ink-2 text-small max-xl:basis-full max-lg:px-1">
                {note}
              </div>
              <div className="flex items-center gap-2 max-xl:ml-auto max-lg:w-full max-sm:[&>button]:px-3.5 max-lg:[&>:last-child]:flex-1">
                {preview && !isWide && (
                  <Button size="lg" icon={Eye} onClick={() => setLooking(true)}>
                    Preview
                  </Button>
                )}
                {buttons}
              </div>
            </div>
          </footer>
        )}
      </div>
      {preview &&
        (isWide ? (
          <div className="min-h-0 min-w-0 py-3 pr-3">{preview}</div>
        ) : (
          <Dialog open={looking} onOpenChange={setLooking} title={previewTitle} size="xl">
            <div className="-mx-5 h-[68dvh] sm:-mx-6">{preview}</div>
          </Dialog>
        ))}
    </div>
  );
}

function Steps({
  names,
  at,
  onStep,
}: {
  names: string[];
  at: number;
  onStep?: (step: number) => void;
}) {
  // Four fit beside each other on a phone only when they stand closer.
  const isTight = names.length > 3;
  const gap = isTight ? "gap-0.5 sm:gap-1.5" : "gap-1.5";
  return (
    <ol className={cn("mt-3 flex items-center sm:mt-4", gap)}>
      {names.map((name, i) => (
        <li key={name} className={cn("flex items-center", gap)}>
          {i > 0 && (
            <span
              aria-hidden
              className={cn(
                "h-0.5 rounded-full transition-colors sm:w-8",
                isTight ? "w-1.5" : "w-5",
                i <= at ? "bg-accent" : "bg-line-2",
              )}
            />
          )}
          <button
            type="button"
            aria-current={i === at ? "step" : undefined}
            onClick={() => onStep?.(i)}
            className={cn(
              "inline-flex h-8 items-center gap-2 rounded-full pr-3 pl-1.5 font-[560] text-small transition-colors pointer-coarse:h-11",
              i === at ? "bg-accent-soft text-accent-ink" : "text-ink-3 hover:text-ink",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "num grid size-5 place-items-center rounded-full text-caption",
                i <= at ? "bg-accent text-on-accent" : "bg-pressed",
              )}
            >
              {i < at ? <Check className="size-3" strokeWidth={3} /> : i + 1}
            </span>
            {name}
          </button>
        </li>
      ))}
    </ol>
  );
}

/** The one of several pictures that is chosen: a ring around it and a check in its corner. */
function Chosen({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "relative block rounded-md outline-2 outline-offset-3 transition-[outline-color]",
        on ? "outline-accent" : "outline-transparent group-hover:outline-line-2",
      )}
    >
      {children}
      {on && (
        <span className="absolute top-2 right-2 grid size-6 animate-pop place-items-center rounded-full bg-accent text-on-accent shadow-pop">
          <Check className="size-3.5" strokeWidth={3} aria-hidden />
        </span>
      )}
    </span>
  );
}

/** Pictures of which one is chosen. The arrow keys choose the next one, as with radio buttons. */
export function PictureChoices({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const all = [
      ...event.currentTarget.querySelectorAll<HTMLElement>("[role=radio]:not(:disabled)"),
    ];
    const at = all.indexOf(event.target as HTMLElement);
    if (!by || at < 0) return;
    event.preventDefault();
    const next = all[(at + by + all.length) % all.length]!;
    next.focus();
    next.click();
  };
  return (
    <div role="radiogroup" aria-label={label} className={className} onKeyDown={move}>
      {children}
    </div>
  );
}

/** Something to choose by its picture. */
export function PictureTile({
  on,
  onPick,
  name,
  note,
  disabled,
  children,
}: {
  on: boolean;
  onPick: () => void;
  name: string;
  note?: ReactNode;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      aria-label={name}
      disabled={disabled}
      onClick={onPick}
      className="group min-w-0 rounded-md text-left disabled:opacity-50"
    >
      <Chosen on={on}>{children}</Chosen>
      <span
        title={name}
        className={cn("mt-2.5 block truncate text-body", on ? "font-[620]" : "font-[560]")}
      >
        {name}
      </span>
      {note && <span className="num block truncate text-ink-3 text-small">{note}</span>}
    </button>
  );
}
