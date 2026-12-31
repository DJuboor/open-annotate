/** The settings of a project: its parts at the left, or first on a phone. Each has an address. */
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Link, Navigate, Outlet, useLocation } from "react-router";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import { DOCKED, useMedia } from "@/lib/media";
import { type Project, useCanInProject, useProject } from "@/shell/project";
import { Page } from "@/ui";
import { inProject, usePeople } from "./people";
import { lengthInWords, whoInWords } from "./talk/talks";
import { workflowOf } from "./workflow";

function words(text: string): string {
  const n = text.trim() ? text.trim().split(/\s+/).length : 0;
  return n ? `${plural(n, "word")} of instructions` : "No instructions yet";
}

/** The parts, each with what it is set to. */
function partsOf(
  project: Project,
  here: number | null,
): { to: string; name: string; now: string }[] {
  const {
    labels_per_item: people,
    review_percent: share,
    min_agreement: least,
    talk,
  } = workflowOf(project);
  const review = share
    ? `${share}% reviewed`
    : people > 1 && least !== null
      ? "differences reviewed"
      : "no review";
  const { questions = [] } = project.label_schema;
  const classes = markable(project.label_schema);
  const asks = [
    classes.length > 0 && plural(classes.length, "class", "classes"),
    questions.length > 0 && plural(questions.length, "question"),
  ].filter(Boolean);
  return [
    { to: "general", name: "Name and instructions", now: words(project.instructions) },
    ...(talk
      ? [
          {
            to: "models",
            name: "Conversations",
            now: `${whoInWords(talk)}, ${lengthInWords(talk)}`,
          },
        ]
      : []),
    {
      to: "work",
      name: "How work goes",
      now: talk ? `One person each, ${review}` : `${count(people)} per item, ${review}`,
    },
    {
      to: "people",
      name: "People",
      now: here === null ? "\u00a0" : `${plural(here, "person", "people")} can open it`,
    },
    {
      to: "schema",
      name: "Label schema",
      now: [`Version ${project.ontology.version}`, ...asks].join(", "),
    },
  ];
}

export default function Settings() {
  const project = useProject();
  const { pathname } = useLocation();
  const isDocked = useMedia(DOCKED);
  const manages = useCanInProject("project.manage");
  const { people, isPending } = usePeople(manages ? project.id : undefined);
  const at = `/projects/${project.id}`;
  if (!manages) return <Navigate to={at} replace />;
  const parts = partsOf(project, isPending ? null : people.filter(inProject).length);
  const open = parts.find((p) => pathname === `${at}/settings/${p.to}`);
  if (!open && !isDocked) return <Navigate to={`${at}/settings/general`} replace />;
  return (
    <Page title="Settings" width="wide">
      <div className="grid items-start gap-x-12 max-md:-mt-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        {(!isDocked || !open) && (
          <nav aria-label="Settings of the project" className="md:sticky md:top-20 md:-ml-3">
            <ul className="space-y-0.5 max-md:divide-y max-md:divide-line">
              {parts.map((p) => (
                <li key={p.to}>
                  <Link
                    to={`${at}/settings/${p.to}`}
                    aria-current={p === open ? "page" : undefined}
                    className={cn(
                      "flex items-center gap-3 rounded-sm px-3 py-2 transition-colors max-md:px-0 max-md:py-4",
                      p === open ? "bg-pressed" : "md:hover:bg-hover",
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-[580] text-body max-md:text-reading">
                        {p.name}
                      </span>
                      <span className="num block truncate text-ink-3 text-small">{p.now}</span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-ink-3 md:hidden" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {open && (
          <div className="min-w-0">
            {isDocked && (
              <Link
                to={`${at}/settings`}
                className="-mt-1 -ml-1.5 mb-1 inline-flex h-11 items-center gap-1 pr-2 text-ink-3 text-small"
              >
                <ChevronLeft className="size-4" aria-hidden />
                All settings
              </Link>
            )}
            <h2 className="mb-6 font-[640] text-title max-md:mb-5">{open.name}</h2>
            <Outlet />
          </div>
        )}
      </div>
    </Page>
  );
}
