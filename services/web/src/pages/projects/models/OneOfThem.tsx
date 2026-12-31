/** What a model marked, shown on one item. */
import { Link, type To } from "react-router";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { useProject } from "@/shell/project";
import { Skeleton } from "@/ui";
import { Preview } from "../../datasets/preview/Preview";
import { useTasks } from "../tasks/data";
import type { TaskFilter } from "../tasks/filters";

/** One item with what the model marked on it, and the way to more. */
export function OneOfThem({
  origin,
  to,
  label,
  sure = 0,
  among,
}: {
  origin: string;
  to: (item: { id: string }) => To;
  label: string;
  /** What it is less sure of is left out. */
  sure?: number;
  /** Which items it is taken from, when not from all that the model answered. */
  among?: TaskFilter;
}) {
  const project = useProject();
  const tasks = useTasks(project.id, { ...among, origin });
  const items = tasks.data?.pages[0]?.items;
  const first = items?.find((t) => t.annotation_count > 0) ?? items?.[0]; // one with something in it
  const { data } = api.useQuery(
    "get",
    "/tasks/{task_id}",
    { params: { path: { task_id: first?.id ?? "" } } },
    { enabled: !!first },
  );
  if (!first || !data) return <Skeleton className="h-64 w-full rounded-lg lg:h-112" />;
  const said = data.others.findLast((s) => s.origin === origin && s.stage === "suggest");
  const { width, height } = data.item;
  const isPicture = !!width && !!height;
  return (
    <div className="relative">
      <div
        className={cn(
          "relative overflow-hidden rounded-lg border bg-stage",
          isPicture ? "max-h-[70vh]" : "h-64 lg:h-112",
        )}
        style={isPicture ? { aspectRatio: width / height } : undefined}
      >
        <Preview
          item={data.item}
          drawn={{
            labels: said?.annotations.filter((a) => (a.confidence ?? 1) >= sure) ?? [],
            schema: project.label_schema,
          }}
        />
      </div>
      <Link to={to(first)} aria-label={label} className="absolute inset-0 rounded-lg" />
    </div>
  );
}
