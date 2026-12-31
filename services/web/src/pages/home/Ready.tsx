import { LayoutGrid } from "lucide-react";
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { ButtonLink } from "@/ui";
import { dueText, isOverdue, priorityText } from "./due";
import { Dots } from "./Rows";

export type Work = Schemas["MyWork"];

const MOST = 1000; // the server counts no further

/** How many tasks of a project somebody can label and review now, given to them or open to all. */
export const toLabel = (w: Work): number => w.to_annotate + w.assigned_to_annotate;
export const toReview = (w: Work): number => w.to_review + w.assigned_to_review;
export const upTo = (n: number): string => (n >= MOST ? `${count(MOST)}+` : count(n));

/** What there is to do in a project, in one line. */
export function WorkNote({ work: w }: { work: Work }) {
  const given = w.assigned_to_annotate + w.assigned_to_review;
  return (
    <Dots>
      {[
        toReview(w) > 0 && `${upTo(toReview(w))} to review`,
        toLabel(w) > 0 && `${upTo(toLabel(w))} to label`,
        given > 0 && `${count(given)} given to you`,
        priorityText(w.priority),
        w.due_at && (
          <span key="due" className={isOverdue(w.due_at) ? "text-warn" : undefined}>
            {dueText(w.due_at)}
          </span>
        ),
      ]}
    </Dots>
  );
}

/** The ways into the queue of a project: reviewing comes first, because others wait for it. */
export function WorkButtons({
  work: w,
  small = false,
  replace,
}: {
  work: Work;
  small?: boolean;
  replace?: boolean;
}) {
  const at = `/projects/${w.project_id}/label`;
  const review = toReview(w) > 0;
  const label = toLabel(w) > 0;
  return (
    <>
      {review && (
        <ButtonLink
          to={`${at}?stage=review`}
          replace={replace}
          size={small ? "sm" : undefined}
          variant="primary"
          aria-label={`Review ${plural(toReview(w), "task")} of ${w.project_name}`}
        >
          Review
        </ButtonLink>
      )}
      {label && (
        <ButtonLink
          to={at}
          replace={replace}
          size={small ? "sm" : undefined}
          variant={review ? "secondary" : "primary"}
          aria-label={`Label ${plural(toLabel(w), "task")} of ${w.project_name}`}
        >
          {review || small ? "Label" : "Start labeling"}
        </ButtonLink>
      )}
      {label && w.many_at_a_time && (
        <ButtonLink
          to={`/projects/${w.project_id}/grid`}
          replace={replace}
          size={small ? "sm" : undefined}
          icon={small ? undefined : LayoutGrid}
          aria-label={`Many at a time, ${w.project_name}`}
        >
          Many at a time
        </ButtonLink>
      )}
    </>
  );
}
