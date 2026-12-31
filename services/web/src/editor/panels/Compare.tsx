/** For reviewers: what each person or model labeled, to compare and to choose from. */
import { Eye, EyeOff, Sparkles } from "lucide-react";
import { http } from "@/api/client";
import { cn } from "@/lib/cn";
import { duration, plural } from "@/lib/format";
import { confirm, IconButton, Person, TextButton, toastError } from "@/ui";
import { useEditor, useSession, useUndecided } from "../context";
import { useEditorActions } from "../Frame";
import { handOver } from "../queue";
import { PanelSection } from "./Section";
import { isCounted } from "./votes";

export function Compare() {
  const session = useSession();
  const { reload } = useEditorActions();
  const space = useEditor((s) => s.workspace);
  const { others, work, task, item, label_schema: schema } = space;
  const comparing = useEditor((s) => s.comparing);
  const undecided = useUndecided();
  if (!others.length) return null;
  const reviewing = work?.stage === "review" && session.stage === "review";
  // The questions themselves show who said what, when there is nothing but answers to count. Those
  // of a chat show it too, but with the answers of one person chosen, so it has to say whose.
  const { classes = [], questions = [] } = schema;
  const people = others.filter((s) => s.stage === "annotate");
  const isBetween = reviewing || (!!undecided && item.modality !== "chat");
  if (isBetween && !classes.length && people.length > 1 && questions.every(isCounted)) return null;
  const shown = session.shown ?? (others.length > 1 ? space.shown : null);
  const nameOf = (set: (typeof others)[number]) =>
    set.user?.name ?? set.origin ?? `Person ${others.indexOf(set) + 1}`;

  const start = async (assignmentId: string) => {
    if (session.state.canUndo) {
      const sure = await confirm({
        title: "Start again from these labels?",
        body: "The changes you made while reviewing are discarded.",
        action: "Start again",
      });
      if (!sure) return;
    }
    await session.flush();
    const { data } = await http.POST("/tasks/{task_id}/base/{assignment_id}", {
      params: { path: { task_id: task.id, assignment_id: assignmentId } },
    });
    handOver(data!, true);
    reload();
  };

  return (
    <PanelSection title={reviewing ? "Labels to review" : "Who labeled this"} count={others.length}>
      {undecided && (
        <p className="-mt-1 px-4 pb-1.5 text-pretty text-ink-2">
          Nobody has decided yet. You see the labels of {nameOf(undecided)}.
        </p>
      )}
      <ul className="max-h-56 overflow-y-auto px-2 pb-2 max-md:max-h-none">
        {others.map((set) => {
          const on = comparing === set.assignment_id;
          return (
            <li
              key={set.assignment_id}
              className={cn(
                "group flex items-center gap-2 rounded-sm px-2 py-1.5",
                on && "bg-accent-soft",
              )}
            >
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 font-medium">
                  {set.user ? (
                    <Person user={set.user} />
                  ) : set.origin ? (
                    <span className="flex min-w-0 items-center gap-2">
                      <Sparkles className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                      <span className="truncate">{set.origin}</span>
                    </span>
                  ) : (
                    nameOf(set)
                  )}
                </p>
                <p className="text-caption text-ink-3">
                  {plural(set.annotations.length, "label")}
                  {set.active_ms > 0 && ` in ${duration(set.active_ms)}`}
                  {set.is_final && " · final"}
                  {set.assignment_id === shown && " · shown"}
                </p>
              </div>
              {reviewing && set.stage !== "review" && (
                <TextButton
                  className={cn(
                    "py-1 text-caption focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:py-3",
                    !on && "pointer-fine:opacity-0",
                  )}
                  onClick={() => start(set.assignment_id).catch(toastError)}
                >
                  Start from this
                </TextButton>
              )}
              <IconButton
                icon={on ? Eye : EyeOff}
                label={on ? "Stop comparing" : "Show on top"}
                size="xs"
                pressed={on}
                onClick={() => session.compare(on ? null : set.assignment_id)}
              />
            </li>
          );
        })}
      </ul>
    </PanelSection>
  );
}
