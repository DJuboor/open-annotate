/** What a file with the labels of several people does: what becomes of the tasks. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { Notice, StateLabel } from "@/ui";

type Found = Schemas["openannotate_server__label_imports__ImportPreview"];

/** "answers of 82 people", after how many there are. */
export const inAnswers = (found: Partial<Found>, part = ""): string =>
  `${found.answers === 1 ? "answer" : "answers"} of ${plural(found.people_count ?? 0, "person", "people")}${part}`;

export function Outcome({ found }: { found: Partial<Found> }) {
  const {
    finished = 0,
    to_review = 0,
    left_open = 0,
    skipped = 0,
    changed_answers,
    complete = true,
  } = found;
  if (changed_answers === 0) {
    return (
      <Notice title="Everything in this file is here already">
        A corrected file replaces what the same people said before.
      </Notice>
    );
  }
  const rows = [
    { state: "done", n: finished, why: "Enough people, and they agree" },
    { state: "review", n: to_review, why: "Somebody has to look at them" },
    { state: "todo", n: left_open, why: "They still need more people" },
    ...(skipped
      ? [{ state: "skipped", n: skipped, why: "Nobody who opened them labeled them" } as const]
      : []),
  ] as const;
  return (
    <div>
      <h3 className="font-[600] text-body">
        What becomes of the tasks{!complete && " in this part of the file"}
      </h3>
      <dl className="mt-1 divide-y divide-line text-body">
        {rows.map(({ state, n, why }) => (
          <div key={state} className="flex min-h-12 items-center gap-4 py-1.5">
            <dt className="min-w-0 flex-1">
              <StateLabel state={state} />
              <span className="block text-ink-3 text-small">{why}</span>
            </dt>
            <dd className="num font-[600] text-heading">{count(n)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
