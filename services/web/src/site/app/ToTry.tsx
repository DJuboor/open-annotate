/** Above the first page of the demo: that everything can be tried, and what to begin with. */
import { Link } from "react-router";
import { api } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Button, Cover, Section } from "@/ui";

/** What somebody does there, in which project of the invented work, and where. */
const TO_TRY: [title: string, project: string, page: string][] = [
  ["See which photos are alike", "Aerial photos", "tasks?view=map"],
  ["Answer for 24 photos at once", "Aerial photos", "grid"],
  ["Check what a model found", "Wildlife cameras", "objects"],
  ["Follow traffic through a video", "Traffic and ships", "label"],
  ["Outline organs in a CT scan", "Organs in CT scans", "label"],
  ["Fit boxes in a 3D scan", "Street in 3D", "label"],
  ["Cut a robot’s work into steps", "A robot picks up a brick", "label"],
  ["Correct a page that a model read", "Pages of papers", "label"],
  ["Box the calls of birds", "Birds in a forest", "label"],
  ["Cut a sentence into words and sounds", "Words and sounds", "label"],
  ["Compare two answers", "Assistant answers", "label"],
  ["Write a rubric for a question", "Write rubrics", "label"],
  ["Talk with two models", "Talk with the new assistant", "label"],
  ["Judge the steps of an agent", "Agent runs", "label"],
];

export function ToTry() {
  const { id: org_id } = useOrg();
  const { data } = api.useQuery("get", "/orgs/{org_id}/projects", { params: { path: { org_id } } });
  const tiles = TO_TRY.flatMap(([title, name, page], i) => {
    const project = data?.find((p) => p.name === name);
    if (!project) return [];
    const isSecond = TO_TRY.slice(0, i).some(([, other]) => other === name);
    const looks = project.covers.slice(isSecond ? 1 : 0);
    return [{ title, to: `/projects/${project.id}/${page}`, looks, modality: project.modality }];
  });
  return (
    <div className="border-line border-b bg-accent-soft/45">
      <div className="mx-auto w-full max-w-[max(84rem,66vw)] px-4 pt-5 pb-5 sm:px-8 sm:pt-7 lg:px-10">
        <Section
          title="This is a demo. Try anything"
          description="The team and its work are invented. What you change stays in this tab, and is gone when you load the page again."
          actions={
            <Button size="sm" onClick={() => window.location.assign("./#install")}>
              Run it yourself
            </Button>
          }
        >
          <ul className="scroll-x -mx-4 grid auto-cols-[9rem] grid-flow-col gap-4 px-4 pb-1 sm:-mx-8 sm:px-8 lg:mx-0 lg:grid-flow-row lg:grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] lg:gap-y-6 lg:overflow-visible lg:px-0">
            {tiles.map(({ title, to, looks, modality }) => (
              <li key={title} className="group relative">
                <Cover
                  looks={looks}
                  modality={modality}
                  room={1}
                  className="aspect-4/3 w-full rounded-md transition-shadow duration-300 group-hover:shadow-pop"
                />
                <Link
                  to={to}
                  className="mt-2.5 block text-pretty font-[580] text-body leading-5 after:absolute after:inset-0 after:rounded-md"
                >
                  {title}
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      </div>
    </div>
  );
}
