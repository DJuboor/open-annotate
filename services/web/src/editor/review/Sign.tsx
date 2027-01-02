/** How far a question is that people answered differently, as a mark at the question itself. */
import { Check } from "lucide-react";
import { cn } from "@/lib/cn";
import { useEditor } from "../context";
import { useStanding } from "./hooks";
import type { Standing } from "./review";

const SAYS: Record<Standing, string> = {
  open: "To decide",
  most: "By majority",
  settled: "Settled",
};

/** Filled where a person has to decide, and a ring where the labels have what most people said. */
export function Sign({ standing, className }: { standing: Standing; className?: string }) {
  const readOnly = useEditor((s) => s.readOnly);
  return (
    <span
      className={cn("grid size-4 shrink-0 place-items-center", className)}
      title={SAYS[standing]}
    >
      {standing === "settled" ? (
        <Check className="size-3.5 text-good" aria-hidden />
      ) : (
        <span
          className={cn(
            "size-2 rounded-full",
            standing === "open" && !readOnly ? "bg-need" : "border-[1.5px] border-ink-4 bg-surface",
          )}
        />
      )}
      <span className="sr-only">{SAYS[standing]}</span>
    </span>
  );
}

/** What the bar of a review asks about now looks like the row of it in a list. */
export const ASKED = "rounded-sm bg-accent-soft";

/** The same for answers, by their keys. Nothing where people agree about all of them. */
export function SignAt({ keys, className }: { keys: readonly string[]; className?: string }) {
  const standing = useStanding(keys);
  return standing && <Sign standing={standing} className={className} />;
}
