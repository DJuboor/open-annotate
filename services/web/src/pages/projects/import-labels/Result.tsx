/** How an import of labels is going, and what it did. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { isRunning, type Job, JobProgress } from "@/shell/Jobs";
import { useProject } from "@/shell/project";
import { Button, ButtonLink, Notice } from "@/ui";
import { inAnswers, Outcome } from "./Everybody";

type Report = Schemas["openannotate_server__label_imports__ImportPreview"];
export type UseAs = NonNullable<Schemas["LabelImport"]["use_as"]>;

export function Result({
  job,
  useAs,
  origin,
  onAgain,
}: {
  job: Job;
  useAs: UseAs;
  origin: string;
  onAgain: () => void;
}) {
  const { id } = useProject();
  if (isRunning(job)) {
    return (
      <div className="max-w-2xl rounded-lg bg-surface px-5 py-5 shadow-card">
        <JobProgress job={job} />
        <p className="mt-2 text-ink-3 text-small">
          This goes on when you leave the page. The ring in the navigation shows how far it is.
        </p>
      </div>
    );
  }
  const report = job.result as Partial<Report> | null;
  const { annotations = 0, matched_items = 0, rows = 0, problems = [] } = report ?? {};
  const { suggested_items = 0, numbers_from } = report ?? {};
  const isAboutPeople = useAs === "everybody";
  const { answers = 0, changed_answers: fresh = 0 } = report ?? {};
  const known = isAboutPeople ? answers - fresh : 0;
  // That is no problem: people saw it before they went on.
  const wrong = problems.filter((p) => p !== numbers_from);
  const elsewhere = rows - matched_items;
  return (
    <div className="max-w-2xl">
      {job.state === "succeeded" ? (
        <h2 className="num">
          <span className="block font-[680] text-[4rem] leading-[0.9] tracking-[-0.05em] sm:text-[5.5rem]">
            {count(isAboutPeople ? fresh : annotations)}
          </span>
          <span className="mt-3 block font-[600] text-heading">
            {known
              ? `${fresh === 1 ? "answer" : "answers"} imported`
              : `${isAboutPeople ? inAnswers(report ?? {}) : annotations === 1 ? "label" : "labels"} imported for ${plural(matched_items, "item")}`}
          </span>
        </h2>
      ) : (
        <h2 className="font-[640] text-title">{job.error ?? "The import was stopped"}</h2>
      )}
      {job.state === "succeeded" && (
        <p className="num mt-1 text-body text-ink-2">
          {
            {
              everybody: known
                ? `${fresh ? "The other" : "All"} ${count(known)} in the file ${known === 1 ? "was" : "were"} here already${wrong.length ? ", except for what is named below" : ""}.`
                : "Each person’s labels count as if they had been made here.",
              suggestions: `People see them as suggestions of ${origin} and correct them.`,
              final: suggested_items
                ? `Those of people are finished. Those of ${origin} are suggestions.`
                : "Their tasks are finished.",
              gold: "They are the known answers of gold tasks now.",
            }[useAs]
          }
          {elsewhere > 0 &&
            ` ${plural(elsewhere, "item")} of the file ${elsewhere === 1 ? "is" : "are"} not in this project.`}
        </p>
      )}
      {job.state === "succeeded" && isAboutPeople && report && (
        <div className="mt-6 max-w-md">
          <Outcome found={report} />
        </div>
      )}
      {wrong.length > 0 && <Problems problems={wrong} className="mt-4" />}
      <div className="mt-7 flex flex-wrap gap-2">
        {job.state === "succeeded" && (
          <ButtonLink
            variant="primary"
            to={
              useAs === "suggestions"
                ? `/projects/${id}/models?origin=${encodeURIComponent(origin)}`
                : `/projects/${id}/tasks${useAs === "final" ? "?state=done" : ""}`
            }
          >
            {useAs === "suggestions"
              ? "Compare with people"
              : isAboutPeople
                ? "See where people disagree"
                : "Show tasks"}
          </ButtonLink>
        )}
        <Button onClick={onAgain}>Import more</Button>
      </div>
    </div>
  );
}

export const Problems = ({ problems, className }: { problems: string[]; className?: string }) => (
  <Notice tone="warn" title="What is changed or left out" className={className}>
    <ul className="mt-1 max-h-64 space-y-0.5 overflow-auto [overflow-wrap:anywhere]">
      {problems.map((problem) => (
        <li key={problem}>{problem}</li>
      ))}
    </ul>
  </Notice>
);
