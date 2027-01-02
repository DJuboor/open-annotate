/** How far a question is that people answered differently, as a mark at the question itself. */
import { Check } from "lucide-react";
import { cn } from "@/lib/cn";
import { useEditor } from "../context";
import { useReview, useStanding } from "./hooks";
import type { Standing } from "./review";

/** Filled where a person has to decide, and a ring where the labels have an answer already. */
export function Sign({ standing, className }: { standing: Standing; className?: string }) {
  const readOnly = useEditor((s) => s.readOnly);
  const wasAccepted = useReview((s) => s.wasAccepted);
  const most = wasAccepted ? "Decided" : "By majority";
  const words = { open: "To decide", most, settled: "Settled" }[standing];
  return (
    <span className={cn("grid size-4 shrink-0 place-items-center", className)} title={words}>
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
      <span className="sr-only">{words}</span>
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
