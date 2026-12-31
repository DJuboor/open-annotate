import type { Schemas } from "@/api/client";
import { count } from "@/lib/format";
import { ProjectNote, ProjectTile, TILES } from "@/pages/projects/Tile";
import { type Job, JobProgress } from "@/shell/Jobs";
import { ButtonLink, Section, StateBar } from "@/ui";
import { byActivity } from "./order";
import { toLabel, toReview, type Work, WorkButtons } from "./Ready";
import { BigCard, CARDS } from "./Rows";

const FEW = 8;

/**
 * The projects where something happens, each with its data and the way into its work. As long as
 * there are only one or two, they are large, so that the next step does not have to be found.
 */
export function Projects({
  projects,
  activity,
  work,
  adding,
}: {
  projects: Schemas["ProjectOut"][];
  activity: Schemas["ProjectActivity"][];
  work: Work[];
  /** The job that is adding samples right now. */
  adding: Job | undefined;
}) {
  const mine = new Map(work.map((w) => [w.project_id, w]));
  const ways = (id: string) => mine.has(id) && <WorkButtons work={mine.get(id)!} small />;
  if (projects.length <= 2 && !adding) {
    return (
      <div className={CARDS(projects.length)}>
        {projects.map((p) => {
          const work = mine.get(p.id);
          return (
            <BigCard
              key={p.id}
              looks={p.covers}
              modality={p.modality}
              title={p.name}
              to={`/projects/${p.id}`}
              note={
                <>
                  <ProjectNote project={p} />
                  <StateBar progress={p.progress} className="mt-4 h-1.5" />
                </>
              }
            >
              {work && toLabel(work) + toReview(work) > 0 ? (
                <WorkButtons work={work} />
              ) : (
                <ButtonLink to={`/projects/${p.id}`}>Open the project</ButtonLink>
              )}
            </BigCard>
          );
        })}
      </div>
    );
  }
  return (
    <Section
      title="Projects"
      actions={
        projects.length > FEW && (
          <ButtonLink to="/projects" size="sm" variant="ghost">
            All {count(projects.length)} projects
          </ButtonLink>
        )
      }
    >
      {adding && (
        <JobProgress className="mb-6 rounded-md bg-surface px-5 py-4 shadow-card" job={adding} />
      )}
      <ul className={TILES}>
        {byActivity(projects, activity)
          .slice(0, FEW)
          .map((p) => (
            <ProjectTile key={p.id} project={p} actions={ways(p.id)} />
          ))}
      </ul>
    </Section>
  );
}
