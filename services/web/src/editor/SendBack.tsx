/** Sending work back: to the one who did it, or to those of several whom it concerns. */
import { useId, useState } from "react";
import { cn } from "@/lib/cn";
import { Checkbox, Person } from "@/ui";
import { said } from "../pages/datasets/said";
import { authorsIn, toLookAgain } from "./authors";
import { useEditor } from "./context";
import { ReasonDialog, useEditorActions } from "./Frame";
import { unlikeMost } from "./panels/votes";

export function SendBack({ onClose }: { onClose: () => void }) {
  const actions = useEditorActions();
  const workspace = useEditor((s) => s.workspace);
  const { others, label_schema: schema } = workspace;
  const labels = useEditor((s) => s.labels);
  const hasChanged = useEditor((s) => s.canUndo || !!s.workspace.work?.version);
  // As they are when the dialog opens. Those whom it concerns come first.
  const [{ authors, again }] = useState(() => {
    const authors = authorsIn(others);
    const unlike = hasChanged ? toLookAgain(authors, [...labels.values()]) : unlikeMost(workspace);
    const again = authors.length === 1 ? authors : unlike;
    return { authors: [...new Set([...again, ...authors])], again };
  });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(
    () => new Set(again.map((s) => s.assignment_id)),
  );
  const isEverybody = chosen.size === authors.length;
  const title = useId();
  const words = inWords(authors, schema);
  return (
    <ReasonDialog
      title="Send this back"
      label="What needs to change?"
      action="Send back"
      ready={isEverybody || chosen.size > 0}
      onClose={onClose}
      onSubmit={(reason) => actions.sendBack(reason, isEverybody ? [] : [...chosen])}
    >
      {authors.length > 1 && (
        <section aria-labelledby={title} className="mt-5">
          <h3 id={title} className="mb-1 font-[600] text-small">
            Whose labels go back?
          </h3>
          <ul className="-mx-2 max-h-64 overflow-y-auto">
            {authors.map((set, i) => {
              const id = set.assignment_id;
              const isChosen = chosen.has(id);
              return (
                <li key={id} className="px-2 py-1.5">
                  <Checkbox
                    checked={isChosen}
                    onChange={(on) =>
                      setChosen(new Set(on ? [...chosen, id] : [...chosen].filter((c) => c !== id)))
                    }
                    hint={<span className="line-clamp-2">{words[i]}</span>}
                  >
                    <span className={cn("inline-flex", !isChosen && "text-ink-2")}>
                      {set.user ? (
                        <Person user={set.user} />
                      ) : (
                        (set.origin ?? `Person ${others.indexOf(set) + 1}`)
                      )}
                    </span>
                  </Checkbox>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </ReasonDialog>
  );
}

/** What each of them said, without the answers that all of them gave. */
function inWords(
  authors: ReturnType<typeof authorsIn>,
  schema: Parameters<typeof said>[1],
): string[] {
  const all = authors.map((s) => said(s.annotations, schema));
  const isShared = (question: string, answer: string) =>
    all.every((s) => s.answers.some((a) => a.question === question && a.answer === answer));
  const names = (schema.questions?.length ?? 0) > 1;
  return all.map(({ things, answers }) => {
    const own = answers.filter((a) => !isShared(a.question, a.answer));
    const parts = [
      ...things.map((t) => `${t.count} ${t.name}`),
      ...(own.length ? own : answers).map((a) => (names ? `${a.question} ${a.answer}` : a.answer)),
    ];
    return parts.join(", ") || "No labels";
  });
}
