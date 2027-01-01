/** For reviewers: what each person or model labeled, to compare and to choose from. */
import { Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { http } from "@/api/client";
import { duration, plural } from "@/lib/format";
import { Avatar, confirm, TextButton, Tooltip, toastError } from "@/ui";
import { useEditor, useSession, useUndecided } from "../context";
import { useEditorActions } from "../Frame";
import { handOver } from "../queue";
import { PanelSection } from "./Section";
import { isCounted } from "./votes";

export function Compare({ actions }: { actions?: ReactNode }) {
  const session = useSession();
  const { reload } = useEditorActions();
  const space = useEditor((s) => s.workspace);
  const { others, work, task, item, label_schema: schema } = space;
  const comparing = useEditor((s) => s.comparing);
  const undecided = useUndecided();
  if (!others.length) return null;
  const reviewing = work?.stage === "review" && session.stage === "review";
  // The questions themselves show who said what, when there is nothing but answers to count. Those
  // of a chat show only faces, so the names stand here.
  const { classes = [], questions = [] } = schema;
  const people = others.filter((s) => s.stage === "annotate");
  const isBetween = (reviewing || !!undecided) && item.modality !== "chat";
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

  const chosen = others.find((s) => s.assignment_id === comparing);
  const names = shortNames(others.map((s) => s.user?.name));
  return (
    <PanelSection
      title={reviewing ? "Labels to review" : "Who labeled this"}
      count={others.length}
      actions={actions}
    >
      <div className="space-y-2 px-3.5 pb-3 text-small">
        {undecided && (
          <p className="-mt-1 text-pretty text-ink-2">
            Nobody has decided yet. You see the labels of {nameOf(undecided)}.
          </p>
        )}
        <div className="-mx-1 flex max-h-40 flex-wrap gap-1 overflow-y-auto p-1">
          {others.map((set, i) => {
            const on = set === chosen;
            return (
              <Tooltip
                key={set.assignment_id}
                content={on ? "Stop showing them" : `Show the labels of ${nameOf(set)}`}
              >
                <button
                  type="button"
                  aria-pressed={on}
                  onClick={() => session.compare(on ? null : set.assignment_id)}
                  className="flex h-7.5 max-w-full items-center gap-1.5 rounded-full border border-line-2 bg-surface pr-3 pl-1 font-[540] transition-colors hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent-ink pointer-coarse:h-11 pointer-coarse:pl-2"
                >
                  {set.origin && !set.user ? (
                    <Sparkles className="ml-1 size-3.5 shrink-0 text-ink-3" aria-hidden />
                  ) : (
                    <Avatar
                      name={nameOf(set)}
                      size="sm"
                      isOnlyName={set.user?.has_account === false}
                    />
                  )}
                  <span className="truncate">{names[i] ?? nameOf(set)}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>
        {chosen && (
          <p className="flex flex-wrap items-baseline gap-x-3 text-ink-2">
            <span className="flex-1">
              {plural(chosen.annotations.length, "label")}
              {chosen.active_ms > 0 && ` in ${duration(chosen.active_ms)}`}
              {chosen.is_final && ", final"}
              {chosen.assignment_id === shown && ", shown"}
            </span>
            {reviewing && chosen.stage !== "review" && (
              <TextButton onClick={() => start(chosen.assignment_id).catch(toastError)}>
                Start from these
              </TextButton>
            )}
          </p>
        )}
      </div>
    </PanelSection>
  );
}

/** First names, where they are enough to tell people apart. */
function shortNames(people: (string | undefined)[]): (string | undefined)[] {
  const first = people.map((name) => name?.split(" ")[0]);
  return people.map((name, i) =>
    first.filter((other) => other === first[i]).length > 1 ? name : first[i],
  );
}
