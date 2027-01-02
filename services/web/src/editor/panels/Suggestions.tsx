/**
 * What is left to check, and a model at work, in a row of its own: in the sheet of a phone, and
 * beside questions, where the work has no bar below it.
 */
import { cn } from "@/lib/cn";
import { useEditor } from "../context";
import { Finding, Right, ToCheck } from "../WorkBar";
import type { Finder } from "./finder";
import { CARD } from "./Section";
import { useToCheck, useToCheckKeys } from "./toCheck";

export function Suggestions({
  finder,
  onCheck,
  onRight,
}: {
  finder?: Finder | null;
  /** Goes to the first one that is left. */
  onCheck?: () => void;
  /** Says that what is selected is right, and goes on. Its button comes where the other one was. */
  onRight?: () => void;
}) {
  const readOnly = useEditor((s) => s.readOnly);
  const toCheck = useToCheck();
  useToCheckKeys(toCheck);
  const isFinding = finder?.progress != null;
  // One answer is checked where it is asked.
  if (readOnly || (!isFinding && !toCheck.hasPlaces && toCheck.count < 2)) return null;
  return (
    <div
      className={cn(
        CARD,
        "shrink-0 flex-row items-center gap-1 px-3 py-1.5 in-data-[size=peek]:pt-0",
      )}
    >
      {isFinding ? (
        <Finding finder={finder} />
      ) : (
        <ToCheck {...toCheck} onCheck={onRight ? undefined : onCheck}>
          {onRight && <Right onRight={onRight} />}
        </ToCheck>
      )}
    </div>
  );
}
