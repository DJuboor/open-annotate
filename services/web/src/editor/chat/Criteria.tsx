/** What the responses to an item are judged by, to read where nobody is asked about it. */
import { cn } from "@/lib/cn";
import { byHeading, type Criterion } from "./content";
import { signed } from "./score";

export function Criteria({
  rubric,
  points,
}: {
  rubric: Criterion[];
  /** Say what each one counts. Without it, only which ones count against a response. */
  points?: boolean;
}) {
  return byHeading(rubric).map(([heading, criteria]) => (
    <section key={heading} className="mt-3 first-of-type:mt-0">
      {heading && <h3 className="font-[580] text-small">{heading}</h3>}
      <ul className="mt-1 list-disc space-y-1.5 pl-4.5 text-small marker:text-ink-3">
        {criteria.map((c) => (
          <li key={c.id} className="[overflow-wrap:anywhere]">
            {c.criterion} <Counts points={c.points} isShown={points} />
            {c.description && <p className="text-caption text-ink-3">{c.description}</p>}
          </li>
        ))}
      </ul>
    </section>
  ));
}

/** What an answer of yes counts, or only that it counts against a response. */
export const Counts = ({ points, isShown }: { points: number; isShown?: boolean }) =>
  (points < 0 || isShown) && (
    <span
      title={points < 0 ? "Counts against the answer" : undefined}
      className={cn(
        "num whitespace-nowrap font-normal text-caption",
        points < 0 ? "text-bad" : "text-ink-3",
      )}
    >
      {isShown ? signed(points) : "Mistake"}
    </span>
  );
