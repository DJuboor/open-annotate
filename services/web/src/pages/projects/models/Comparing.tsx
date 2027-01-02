/** Finding out how good a model is: people answer the same items without seeing what it said. */
import { Link } from "react-router";
import { api, refresh } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Button, toastError } from "@/ui";
import { items } from "../workflow";
import { REFRESH } from "./rest";
import type { ProjectModels } from "./Trial";
import { type FirstPass, leastSure, roundUp } from "./words";

/** What is missing, why, and the button that gets it. */
export function Comparing({
  found,
  model,
  isBusy,
  isMain,
  isBrief,
}: {
  found: FirstPass;
  model?: ProjectModels["models"][number];
  isBusy: boolean;
  /** Whether this is the next step. */
  isMain: boolean;
  /** Where the page has said already what this is about. */
  isBrief?: boolean;
}) {
  const project = useProject();
  const missing = Math.max(found.needed - found.compared, 0);
  const waiting = project.workflow.blind_percent === 100 ? found.open : 0;
  const compare = api.useMutation("post", "/projects/{project_id}/suggestions/compare", {
    onSuccess: () => refresh(...REFRESH, "/projects/{project_id}/tasks/query"),
    onError: toastError,
  });
  const more = api.useMutation("post", "/projects/{project_id}/suggestions", {
    onSuccess: () => refresh(...REFRESH),
    onError: toastError,
  });
  const params = { path: { project_id: project.id } };
  const wanted = Math.max(roundUp(found.more ?? 0), 100);
  const isShort = found.open < Math.max(missing, 1);
  const variant = isMain ? "primary" : "secondary";
  const some = (n: number) => items(n, project.modality);
  return (
    <>
      <p className={cn("text-pretty text-body text-ink-2", isBrief && !waiting && "hidden")}>
        {waiting > 0
          ? `${some(waiting)} ${waiting === 1 ? "waits" : "wait"} for people`
          : found.open > 0
            ? "People answer without seeing its answers"
            : "Everything is compared"}
        {found.in_review > 0 && `, ${count(found.in_review)} in review`}
      </p>
      {found.open > 0 && !isBrief && project.member_count <= 1 && (
        <p className="mt-2 text-body">
          {project.member_count === 0 ? "Nobody is" : "Only one person is"} in this project.{" "}
          <Link
            to={`/projects/${project.id}/settings/people`}
            className="text-accent-ink underline-offset-3 hover:underline"
          >
            Add people
          </Link>
        </p>
      )}
      <div className={cn("flex flex-wrap gap-2 empty:hidden", (!isBrief || waiting > 0) && "mt-4")}>
        {waiting === 0 && found.open > 0 && (
          <Button
            variant={variant}
            loading={compare.isPending}
            onClick={() =>
              compare.mutate({ params, body: { origin: found.origin, limit: wanted } })
            }
          >
            Compare {some(Math.min(wanted, found.open))}
          </Button>
        )}
        {isShort && model && found.unanswered > 0 && (
          <Button
            variant={variant}
            loading={more.isPending}
            disabled={isBusy}
            onClick={() =>
              more.mutate({
                params,
                body: {
                  model_connection_id: model.id,
                  limit: Math.min(wanted, found.unanswered),
                  resume: true,
                  compare: true,
                  finished: false,
                  prioritize: false,
                  min_confidence: leastSure(project),
                },
              })
            }
          >
            Compare {plural(Math.min(wanted, found.unanswered), "more item")}
          </Button>
        )}
      </div>
    </>
  );
}
