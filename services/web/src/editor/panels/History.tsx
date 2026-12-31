/** What happened to a task so far: who labeled it, sent it back, accepted it, and their words. */
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { api } from "@/api/client";
import { useShortcuts } from "@/lib/shortcuts";
import { history } from "@/pages/projects/tasks/words";
import { Ago, IconButton, LoadError, Skeleton, Waiting } from "@/ui";
import { useEditor } from "../context";

/** The heading of what stands in place of the labels for a while. */
export function AsideHeader({ title, onClose }: { title: string; onClose: () => void }) {
  useShortcuts([{ keys: "escape", inFields: true, run: onClose }], true, true);
  return (
    <header className="flex h-12 shrink-0 items-center justify-between pr-2 pl-4 font-[620] text-body">
      <h2>{title}</h2>
      <IconButton icon={X} label="Close" keys="escape" size="xs" onClick={onClose} />
    </header>
  );
}

export function History({ onClose }: { onClose: () => void }) {
  const { task, others } = useEditor((s) => s.workspace);
  const events = api.useQuery(
    "get",
    "/tasks/{task_id}/history",
    { params: { path: { task_id: task.id } } },
    { staleTime: 0 },
  );
  // Reviewers who should not know whose labels they see get no names at all.
  const told =
    events.data &&
    history(
      events.data.some((e) => e.user)
        ? events.data
        : events.data.map((e) => ({ ...e, user: { id: "", name: "Somebody", email: "" } })),
      others,
    );
  let body: ReactNode;
  if (events.error) body = <LoadError error={events.error} retry={() => void events.refetch()} />;
  else if (!told) {
    body = (
      <Waiting>
        <div className="space-y-3">
          <Skeleton className="w-3/4" />
          <Skeleton className="w-1/2" />
        </div>
      </Waiting>
    );
  } else if (!told.length) {
    body = <p className="text-ink-2">Nobody has finished work on this task yet.</p>;
  } else {
    body = (
      <ol className="space-y-5">
        {told.toReversed().map((e) => (
          <li key={e.id}>
            <p className="text-pretty font-[540] leading-snug">{e.text}</p>
            <p className="mt-0.5 text-caption text-ink-3">
              <Ago value={e.at} />
            </p>
            {e.comment && (
              <p className="mt-2 rounded-sm bg-hover px-3 py-2 leading-normal [overflow-wrap:anywhere]">
                {e.comment}
              </p>
            )}
          </li>
        ))}
      </ol>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AsideHeader title="History" onClose={onClose} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-1 pb-6">{body}</div>
    </div>
  );
}
