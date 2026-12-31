/** What happens with a model, from its first answers to work it finishes, and where this project is. */
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export interface Step {
  name: string;
  /** How far it is, or what it means as long as nothing has happened. */
  note: ReactNode;
}

export function Flow({
  steps,
  at,
  className,
}: {
  steps: Step[];
  /** The step that is next. After the last one everything is done. */
  at: number;
  className?: string;
}) {
  const here = steps[at];
  return (
    <div className={className}>
      <ol
        aria-label="How far this project is"
        className="grid auto-cols-fr grid-flow-col gap-1.5 sm:gap-4"
      >
        {steps.map(({ name, note }, i) => (
          <li key={name} aria-current={i === at ? "step" : undefined} className="min-w-0">
            <span
              aria-hidden
              className={cn(
                "block h-1 rounded-full transition-colors duration-250",
                i < at ? "bg-accent" : i === at ? "bg-ink" : "bg-pressed",
              )}
            />
            <p
              className={cn(
                "mt-2.5 flex items-center gap-1.5 font-[620] text-body max-sm:sr-only",
                i !== at && "text-ink-2",
              )}
            >
              {i < at && <Check className="size-4 text-accent-ink" aria-hidden />}
              {name}
            </p>
            <p className="num mt-0.5 text-pretty text-ink-3 text-small max-sm:sr-only">{note}</p>
          </li>
        ))}
      </ol>
      {here && (
        <p aria-hidden className="mt-2.5 text-small sm:hidden">
          <span className="num text-ink-3">
            {at + 1} of {steps.length}
          </span>{" "}
          <span className="font-[620]">{here.name}</span>
        </p>
      )}
    </div>
  );
}
