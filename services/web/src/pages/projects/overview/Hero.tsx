/** How far a project is, as large as it deserves, over a picture of all its data. */
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, date, percent } from "@/lib/format";
import { useProjectMaps } from "@/pages/explore/data";
import { useDoubts } from "@/pages/explore/doubts";
import { MapPicture } from "@/pages/explore/MapPicture";
import { type Project, useCanInProject, useProject } from "@/shell/project";
import { ButtonLink, Cover, Info, STATE_NAMES, StateBar, StateGlyph, type TaskState } from "@/ui";
import { toDueDate } from "../dates";
import { tasksAt } from "../parts";
import { items, paceInWords } from "../workflow";

const STATES: TaskState[] = ["done", "review", "todo", "skipped"];
/** With fewer items, their pictures say more than dots. */
const ENOUGH = 100;

export function Hero({
  progress,
  forecast,
  actions,
}: {
  progress: Schemas["Progress"];
  forecast: Schemas["Forecast"] | undefined;
  /** What else can be done here. */
  actions: ReactNode;
}) {
  const project = useProject();
  const maps = useProjectMaps(project.id);
  const made = maps.data?.find((m) => m.map && m.items >= ENOUGH)?.map;
  const at = tasksAt(project.id);
  const { total, done } = progress;
  const open = useDoubts(project.id).data?.open ?? 0;
  const reviews = useCanInProject("task.review");
  return (
    <section
      aria-label="How far it is"
      className="relative isolate flex flex-col overflow-hidden rounded-lg bg-[var(--map)] shadow-card lg:min-h-[max(23rem,min(21vw,42vh))]"
    >
      <Link
        to={at}
        viewTransition
        aria-label="Explore the data"
        className={cn(
          "group block overflow-hidden rounded-lg max-lg:h-52 max-lg:rounded-b-none",
          made ? "lg:absolute lg:inset-0" : "lg:absolute lg:inset-y-0 lg:right-0 lg:left-[27rem]",
        )}
      >
        {made ? (
          <MapPicture
            scope={{ kind: "project", id: project.id, modality: project.modality }}
            made={made}
            by="state"
            className="h-full"
          />
        ) : (
          maps.data && (
            <Cover
              looks={project.covers}
              modality={project.modality}
              room={5}
              className="h-full rounded-none lg:[mask-image:linear-gradient(to_right,transparent,#000_16%)]"
            />
          )
        )}
      </Link>
      <div
        data-panel
        className="pointer-events-none relative flex flex-1 flex-col justify-center p-5 sm:p-8 lg:w-[27rem] lg:p-10 [&_a]:pointer-events-auto [&_button]:pointer-events-auto"
      >
        <p className="max-sm:flex max-sm:items-baseline max-sm:gap-2.5">
          <span className="num block font-[680] text-[4rem] leading-[0.86] tracking-[-0.055em] sm:text-[7.5rem]">
            {percent(total ? done / total : 0)}
          </span>
          <span className="num block font-[600] text-heading sm:mt-4">
            of {items(total, project.modality)} done
          </span>
        </p>
        <StateBar progress={progress} className="mt-4 h-2" />
        <ul className="-ml-2 mt-3 flex flex-wrap gap-x-1 gap-y-0.5 max-sm:-mx-1.5 max-sm:gap-x-0">
          {STATES.map((state) =>
            progress[state] || state === "todo" ? (
              <li key={state}>
                <Link
                  to={tasksAt(project.id, { state })}
                  className="inline-flex h-8 items-center gap-1.5 rounded-sm px-2 text-small transition-colors hover:bg-hover max-sm:px-1.5 pointer-coarse:h-11"
                >
                  <StateGlyph state={state} />
                  <span className="num font-[620]">{count(progress[state])}</span>
                  <span className="text-ink-2">{STATE_NAMES[state].toLowerCase()}</span>
                </Link>
              </li>
            ) : null,
          )}
        </ul>
        {forecast && (forecast.per_day > 0 || !forecast.remaining) && total > 0 && (
          <p className="mt-3 text-pretty text-ink-2 text-small max-sm:mt-1">
            {outlook(forecast, project)}{" "}
            <Info>{forecast.remaining > 0 && `${paceInWords(forecast.per_day)}.`}</Info>
          </p>
        )}
        <div className="mt-5 flex flex-wrap gap-2 max-sm:mt-4 lg:-mr-10">
          {reviews && open > 0 && (
            <ButtonLink
              variant="need"
              to={tasksAt(project.id, { view: "map" })}
              className="max-sm:w-full"
            >
              Check {items(open, project.modality)}
            </ButtonLink>
          )}
          <div className="flex gap-2 max-sm:w-full max-sm:*:grow max-sm:*:px-3 sm:contents max-sm:[&_svg]:hidden">
            <ButtonLink to={at} viewTransition icon={ArrowUpRight}>
              Explore
            </ButtonLink>
            {actions}
          </div>
        </div>
      </div>
    </section>
  );
}

/** When it will be done, said as carefully as such a guess deserves. */
function outlook({ remaining, done_on }: Schemas["Forecast"], project: Project): string {
  if (!remaining) return "Everything is done";
  const end = done_on ? `Done around ${date(`${done_on}T12:00:00`)}` : "More than ten years to go";
  return `${end}${toDueDate({ ...project, done_on })}`;
}
