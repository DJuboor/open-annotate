/** How many items need a decision, above photos and lists, with the way to settle them. */
import { useEffect, useRef } from "react";
import { useAddress } from "@/lib/address";
import { count } from "@/lib/format";
import { useCanInProject, useProject } from "@/shell/project";
import { Button } from "@/ui";
import { items } from "../projects/workflow";
import type { ItemsAt } from "./data";
import { idsIn, useDecided } from "./decided";
import { useDoubts, useSaving } from "./doubts";

export function NeedsLine({
  items: shown,
  isFiltered,
}: {
  /** What is on the wall below. It is read again when something was decided. */
  items?: ItemsAt;
  /** Above some of the items, this would seem to be about those. */
  isFiltered: boolean;
}) {
  const project = useProject();
  const reviews = useCanInProject("task.review");
  const { set } = useAddress();
  const { data } = useDoubts(project.id);
  const open = data?.open;
  const last = useRef(open);
  useEffect(() => {
    if (last.current !== undefined && last.current !== open) shown?.renew();
    last.current = open;
  }, [open, shown]);
  const first = data?.doubts.find((d) => d.open);
  const { kept } = useDecided(project.id);
  const saving = useSaving(first?.id ?? "");
  if (!data || !first || isFiltered) return null;
  const decided = idsIn(kept, first.id).filter((id) => !kept[id]!.isOpen).length - saving;
  const isOne = data.open === 1;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md bg-need-soft py-2 pr-2 pl-4 text-need-ink">
      <p className="num min-w-0 flex-1 py-1 font-[600] text-small">
        {items(data.open, project.modality)} {isOne ? "needs" : "need"} somebody to decide
        {reviews && decided > 0 && (
          <span className="block font-normal">
            You have decided {count(decided)} and not settled {decided === 1 ? "it" : "them"} yet
          </span>
        )}
      </p>
      {reviews && (
        <Button
          variant="need"
          size="sm"
          onClick={() => set({ doubt: first.id, settle: "1" }, { push: true })}
        >
          Settle {isOne ? "it" : "them"}
        </Button>
      )}
    </div>
  );
}
