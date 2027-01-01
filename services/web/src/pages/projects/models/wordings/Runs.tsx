/** What models ran with in this project, so that two runs can be compared. */
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, dateTime, listed, percent, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Section, Swatch } from "@/ui";
import { thingOf } from "./results";

type Run = Schemas["RunOut"];

export const useRuns = (projectId: string) =>
  api.useQuery("get", "/projects/{project_id}/suggestions", {
    params: { path: { project_id: projectId } },
  }).data ?? [];

const STATES: Partial<Record<Run["state"], string>> = {
  queued: "Waiting",
  running: "Running",
  failed: "Stopped by an error",
  cancelled: "Stopped",
};

/** What a class was called in a run unless that is its name, and from which limit on finds counted. */
function asked(run: Run, { id, name }: { id: string; name: string }) {
  const words = [run.class_prompts[id] ?? []].flat();
  if (!words.length) return null;
  return {
    words: words.length === 1 && words[0] === name ? "" : listed(words.map((w) => `“${w}”`)),
    limit: percent(run.limits[id] ?? run.min_confidence),
  };
}
const same = (a: ReturnType<typeof asked>, b: ReturnType<typeof asked>): boolean =>
  a?.words === b?.words && a?.limit === b?.limit;

export function Runs({ runs }: { runs: Run[] }) {
  const project = useProject();
  const classes = project.label_schema.classes ?? [];
  if (!runs.length) return null;
  return (
    <Section title="Runs so far">
      <ul id="runs" className="divide-y divide-line border-y">
        {runs.map((run, n) => {
          const before = runs[n + 1];
          const state = STATES[run.state];
          return (
            <li key={run.id} className="grid gap-x-8 gap-y-2 py-4 lg:grid-cols-[15rem_1fr_auto]">
              <div className="min-w-0 text-small">
                <p className="num font-[600] text-body">{dateTime(run.created_at)}</p>
                <p className="truncate text-ink-2">{run.model ?? "A model that was removed"}</p>
                {run.version && <p className="truncate text-ink-3">{run.version}</p>}
              </div>
              <ul className="flex flex-wrap content-start gap-x-2 gap-y-1.5 text-small">
                {classes.map((c) => {
                  const now = asked(run, c);
                  const isOther = !!before && !same(now, asked(before, c));
                  if (!now && !isOther) return null;
                  return (
                    <li
                      key={c.id}
                      className={cn(
                        "flex min-h-7 items-center gap-2 rounded-[9px] px-2.5 py-1",
                        isOther ? "bg-accent-soft text-accent-ink" : "bg-hover",
                      )}
                    >
                      <Swatch color={c.color ?? "var(--ink-4)"} />
                      <span className="num">
                        <span className="font-[600]">{c.name}</span>
                        {now
                          ? `${now.words && `: ${now.words}`} from ${now.limit}`
                          : " was left out"}
                        {isOther && <span className="sr-only"> (not as in the run before)</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
              <div className="num text-small lg:text-right">
                {state && <p className="text-ink-2">{state}</p>}
                {run.labels !== null && run.labeled !== null && (
                  <p>
                    {count(run.labels)} labels in {plural(run.labeled, thingOf(project.modality))}
                  </p>
                )}
                {run.origin && (
                  <Link
                    to={`/projects/${project.id}/models?${new URLSearchParams({ origin: run.origin, look: "all" })}`}
                    className="inline-flex items-center text-accent-ink hover:underline pointer-coarse:min-h-11"
                  >
                    Look at them
                  </Link>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {runs.length > 1 && (
        <p className="mt-3 text-ink-3 text-small">
          Marked is what was not the same in the run before.
        </p>
      )}
    </Section>
  );
}
