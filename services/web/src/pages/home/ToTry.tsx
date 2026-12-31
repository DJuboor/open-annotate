import { Link } from "react-router";
import type { Schemas } from "@/api/client";
import { timeOfDay } from "@/lib/format";
import { useMe } from "@/shell/me";
import { Cover, OutsideLink, Section } from "@/ui";

/** In the public demo: how long the copy of a visitor is there, and what to begin with. */
export function ToTry({ projects }: { projects: Schemas["ProjectOut"][] }) {
  const { visit } = useMe();
  if (!visit) return null;
  const tiles = visit.to_try.flatMap((it, i) => {
    const project = projects.find((p) => p.id === it.project_id);
    if (!project) return [];
    const again = visit.to_try.findIndex((other) => other.project_id === it.project_id) < i;
    return [{ ...it, looks: project.covers.slice(again ? 1 : 0), modality: project.modality }];
  });
  return (
    <Section
      className="mb-12"
      title={`This copy of the demo is yours until ${timeOfDay(visit.until)}`}
      description="The team and its work are invented. Change what you like: nobody else sees it, and it is deleted afterwards."
      actions={
        <OutsideLink href="https://openannotate.org/#install" size="sm">
          Run it yourself
        </OutsideLink>
      }
    >
      <ul className="scroll-x -mx-4 grid auto-cols-[minmax(9rem,1fr)] grid-flow-col gap-4 px-4 pb-1 sm:-mx-8 sm:px-8 lg:mx-0 lg:px-0">
        {tiles.map(({ title, project_id, page, looks, modality }) => (
          <li key={title} className="group relative">
            <Cover
              looks={looks}
              modality={modality}
              room={1}
              className="aspect-4/3 w-full rounded-md transition-shadow duration-300 group-hover:shadow-pop"
            />
            <Link
              to={`/projects/${project_id}/${page}`}
              className="mt-2.5 block text-pretty font-[580] text-body leading-5 after:absolute after:inset-0 after:rounded-md"
            >
              {title}
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  );
}
