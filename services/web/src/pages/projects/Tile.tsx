/** Projects as tiles: their own data as the picture, how far they are, and the way into the work. */
import type { ReactNode } from "react";
import { Link, useViewTransitionState } from "react-router";
import { api, queries, type Schemas } from "@/api/client";
import { count, percent } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { Cover, Skeleton, StateBar } from "@/ui";
import { daysSince } from "./dates";
import { Faces } from "./parts";

type Project = Schemas["ProjectOut"];

export const TILES =
  "grid grid-cols-[repeat(auto-fill,minmax(min(17.5rem,100%),1fr))] gap-x-6 gap-y-9 max-sm:gap-y-6";

/** Loads a project before somebody opens it, so its page is there at once. */
export const prefetchProject = (id: string) =>
  void queries.prefetchQuery(
    api.queryOptions("get", "/projects/{project_id}", { params: { path: { project_id: id } } }),
  );

/** What is left to do in a project, and whether it is late. */
export function ProjectNote({ project: p }: { project: Project }) {
  const { total, done, todo, review } = p.progress;
  const late = p.due_at && todo + review > 0 ? daysSince(p.due_at) : -1;
  if (!total) return "No data yet";
  return (
    <>
      {late >= 0 && (
        <span className="font-[580] text-warn">
          {late === 0 ? "Due today" : `${late} ${late === 1 ? "day" : "days"} late`}
          {" · "}
        </span>
      )}
      {p.priority !== 0 && `Priority ${count(p.priority)} · `}
      {todo + review > 0
        ? [review > 0 && `${count(review)} to review`, todo > 0 && `${count(todo)} to label`]
            .filter(Boolean)
            .join(", ")
        : done === total
          ? `All ${count(total)} done`
          : `${count(done)} done, ${count(total - done)} skipped`}
    </>
  );
}

/** On phones it lies on its side, so that several fit on the screen. */
export function ProjectTile({
  project: p,
  actions,
}: {
  project: Project;
  /** Shortcuts into the work. They appear on the picture. */
  actions?: ReactNode;
}) {
  const to = `/projects/${p.id}`;
  const opens = useViewTransitionState(to); // the picture flies into the bar of the project
  const phone = useMedia(PHONE);
  const { total, done } = p.progress;
  return (
    <li
      className="group relative flex min-w-0 gap-3 max-sm:items-center max-sm:gap-4 sm:flex-col"
      onPointerEnter={() => prefetchProject(p.id)}
    >
      <div className="relative max-sm:w-28 max-sm:shrink-0">
        <Cover
          looks={p.covers}
          modality={p.modality}
          room={phone ? 1 : 3}
          className="aspect-16/10 w-full rounded-md transition-[scale,box-shadow] duration-400 group-hover:shadow-pop max-sm:aspect-4/3 max-sm:rounded-sm sm:group-hover:scale-[1.015]"
          style={{ viewTransitionName: opens ? "project-cover" : undefined }}
        />
        {actions && (
          <div className="absolute right-3 bottom-3 z-1 flex gap-1.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:hidden">
            {actions}
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <Link
            to={to}
            viewTransition
            title={p.name}
            className="min-w-0 flex-1 truncate font-[620] text-body after:absolute after:inset-0 after:rounded-md max-sm:line-clamp-2 max-sm:whitespace-normal"
          >
            {p.name}
          </Link>
          {total > 0 && <span className="num font-[620] text-ink-2">{percent(done / total)}</span>}
        </div>
        {total > 0 ? (
          <>
            <StateBar progress={p.progress} className="mt-2 h-1.5" />
            <div className="mt-2 flex h-6 items-center justify-between gap-3 text-ink-3 text-small">
              <p className="num truncate">
                <ProjectNote project={p} />
              </p>
              {p.people_count > 0 && !phone && (
                <Faces people={p.people.slice(0, 3)} total={p.people_count} />
              )}
            </div>
          </>
        ) : (
          <p className="mt-1 text-ink-3 text-small">
            <ProjectNote project={p} />
          </p>
        )}
      </div>
    </li>
  );
}

/** Has the shape of the tiles while they load. */
export const TileSkeletons = ({ count = 6 }: { count?: number }) => (
  <ul className={TILES}>
    {Array.from({ length: count }, (_, i) => (
      <li key={i} className="flex gap-3 max-sm:items-center max-sm:gap-4 sm:flex-col">
        <Skeleton className="aspect-16/10 h-auto w-full rounded-md max-sm:aspect-4/3 max-sm:w-28 max-sm:rounded-sm" />
        <div className="flex-1">
          <Skeleton className="w-3/5" />
          <Skeleton className="mt-3 h-1.5 w-full" />
          <Skeleton className="mt-3 h-3 w-2/5" />
        </div>
      </li>
    ))}
  </ul>
);
