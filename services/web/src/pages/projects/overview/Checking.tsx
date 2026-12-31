/** The first groups of tasks that need somebody to decide, each a click away from being settled. */
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { useDoubts } from "@/pages/explore/doubts";
import { inWords, Ring } from "@/pages/explore/Needs";
import { useCanInProject, useProject } from "@/shell/project";
import { ButtonLink, LoadError, Skeleton, Thumb, Waiting } from "@/ui";
import { tasksAt } from "../parts";

const FEW = 4;

export function Checking() {
  const project = useProject();
  const reviews = useCanInProject("task.review");
  const { data, error, refetch } = useDoubts(project.id);
  if (error && !data) return <LoadError error={error} retry={refetch} className="py-6" />;
  if (!data?.computed_at) {
    return (
      <Waiting>
        <Skeleton className="h-56 w-full rounded-lg" />
      </Waiting>
    );
  }
  const open = data.doubts
    .map((doubt, i) => ({ doubt, number: i + 1 }))
    .filter((d) => d.doubt.open);
  if (!open.length) return null;
  return (
    <section className="@container overflow-hidden rounded-lg bg-surface shadow-card">
      <h2 className="px-5 pt-4.5 font-[640] text-heading">Needs checking</h2>
      <p className="mt-1 text-pretty px-5 pb-2 text-ink-2 text-small">
        {inWords(data, project.modality)}
      </p>
      <ol className={cn(open.length > 1 && "@4xl:grid @4xl:grid-cols-2")}>
        {open.slice(0, FEW).map(({ doubt, number }) => (
          <li
            key={doubt.id}
            className="relative flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-hover"
          >
            <Ring number={number} state="open" />
            {doubt.examples.some((item) => item.thumb_url) && (
              <span className="flex gap-0.5 max-sm:hidden">
                {doubt.examples.slice(0, 2).map((item) => (
                  <Thumb key={item.id} item={item} className="size-11 rounded-sm" />
                ))}
              </span>
            )}
            <Link
              to={tasksAt(project.id, { doubt: doubt.id, view: "map" })}
              className="min-w-0 flex-1 font-[580] text-body after:absolute after:inset-0"
            >
              {doubt.title}
            </Link>
            {reviews ? (
              <ButtonLink
                variant="need"
                size="sm"
                className="relative"
                aria-label={`Settle ${count(doubt.open)}: ${doubt.title}`}
                to={tasksAt(project.id, { doubt: doubt.id, view: "map", settle: "1" })}
              >
                Settle {count(doubt.open)}
              </ButtonLink>
            ) : (
              <span className="num text-ink-2">{count(doubt.open)}</span>
            )}
          </li>
        ))}
      </ol>
      {open.length > FEW && (
        <Link
          to={tasksAt(project.id, { view: "map" })}
          className="flex h-11 items-center gap-1.5 border-t px-5 font-[560] text-ink-2 text-small transition-colors hover:bg-hover hover:text-ink"
        >
          All {count(open.length)} groups
          <ArrowRight aria-hidden className="size-4" />
        </Link>
      )}
    </section>
  );
}
