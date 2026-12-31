/**
 * What somebody sees before an editor is there: the same frame, with what is known already. The
 * name and the picture come from the list they came from, so nothing jumps when the work appears.
 */
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { IconButton, ItemName, Skeleton, Waiting } from "@/ui";
import { SMALL } from "./Frame";
import { JustDone } from "./JustDone";
import type { Known } from "./known";

export function Opening({
  known,
  note,
  onLeave,
}: {
  known: Known;
  /** Why it takes longer than usual. */
  note?: string;
  onLeave: () => void;
}) {
  const small = useMedia(SMALL);
  const { name = known.project, project, thumb_url, preview } = known;
  const sheet = "rounded-md bg-surface shadow-card";
  return (
    <div
      role="status"
      aria-label="Loading"
      className="flex h-dvh flex-col bg-ground pt-[env(safe-area-inset-top)] text-small"
    >
      <header className="flex h-14 shrink-0 items-center gap-2 px-2.5 max-md:gap-1 max-md:px-1.5">
        <IconButton icon={ArrowLeft} label="Leave" onClick={onLeave} />
        <div className="min-w-0">
          <ItemName name={name ?? ""} className="font-[600] text-body leading-5" />
          {project !== name && <p className="truncate text-caption text-ink-3">{project}</p>}
          <JustDone />
        </div>
      </header>
      <div className={cn("flex min-h-0 flex-1", !small && "gap-2.5 px-2.5 pb-2.5")}>
        <div className={cn("min-w-0 flex-1 overflow-hidden", small ? "bg-canvas" : sheet)}>
          {thumb_url ? (
            <img src={thumb_url} alt="" className="size-full object-contain" />
          ) : (
            <div className="mx-auto max-w-[40rem] px-8 pt-16">
              {preview ? (
                <p className="line-clamp-6 text-pretty text-reading">{preview}</p>
              ) : (
                <Waiting>
                  <div className="space-y-4">
                    <Skeleton className="w-3/4" />
                    <Skeleton className="w-full" />
                    <Skeleton className="w-5/6" />
                    {note && <p className="pt-3 text-body text-ink-2">{note}</p>}
                  </div>
                </Waiting>
              )}
            </div>
          )}
        </div>
        {!small && <div className={cn("w-80 shrink-0", sheet)} />}
      </div>
      {small && <div className="h-49 shrink-0 rounded-t-xl bg-raised shadow-dialog" />}
    </div>
  );
}
