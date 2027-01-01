/** Finishing the pictures that are left, once the model is good enough at every class. */
import { Link } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { count, listed, plural } from "@/lib/format";
import { isRunning, useJob } from "@/shell/Jobs";
import { useCanInProject, useProject } from "@/shell/project";
import { Button, Select, toast, toastError } from "@/ui";
import { tasksAt } from "../parts";
import { checkable } from "./checkable";
import { isGoodEnough } from "./Numbers";

type Found = Schemas["FoundObjects"];

const GOALS = [0.7, 0.8, 0.85, 0.9, 0.95, 0.98];
/** What the server writes down as what finished them. */
export const CHECKED = "Checked object by object";

const refreshAll = () =>
  refresh("/projects/{project_id}", "/projects/{project_id}/objects", "/orgs/{org_id}/jobs");

export function Finish({ found }: { found: Found }) {
  const project = useProject();
  const mayFinish = useCanInProject("project.manage");
  const { finishing, goal } = found;
  const params = { path: { project_id: project.id } };
  const finish = api.useMutation("post", "/projects/{project_id}/objects/finish", {
    onSuccess: refreshAll,
    onError: toastError,
  });
  const reopen = api.useMutation("post", "/projects/{project_id}/tasks/edit", {
    onSuccess: refreshAll,
    onError: toastError,
  });
  const finishes = useJob(finish.data?.id, (job) => {
    const people = Number(job.result?.for_people ?? 0);
    if (job.state === "succeeded")
      toast(
        `Finished ${plural(Number(job.result?.finished), "picture")}${people ? `. ${count(people)} lack something, so people open them` : ""}`,
      );
    return refreshAll();
  });
  const reopens = useJob(reopen.data?.job?.id, refreshAll);
  const isBusy = isRunning(finishes) || isRunning(reopens);
  const isSeen = (c: Schemas["FoundClass"]) =>
    c.left + c.right + c.wrong + c.other + c.recall.total > 0;
  const seen = found.classes.filter(isSeen);
  const unseen = checkable(project).filter((c) =>
    found.classes.some((f) => f.class_id === c.id && !isSeen(f)),
  );
  const there = seen.filter(isGoodEnough).length;
  const isOffered = finishing.is_ready && !finishing.never && finishing.pictures > 0;
  const least = (of: (c: Schemas["FoundClass"]) => number | null) =>
    `${Math.floor(Math.min(...seen.map((c) => of(c) ?? 1)) * 100)}%`;

  return (
    <section className="space-y-3 px-3 text-caption text-ink-2">
      {finishing.never ? (
        <p className="text-pretty">People open every picture here: {finishing.never}.</p>
      ) : (
        <div className="flex items-center gap-2">
          <h3 className="flex-1 font-[600] text-ink text-small">Goal for every class</h3>
          {mayFinish ? <Goal goal={goal} /> : <span className="num">{percentOf(goal)}</span>}
        </div>
      )}
      {isOffered ? (
        <>
          <p className="num text-pretty">
            In every class at least {least((c) => (c.left ? c.precision_left.low : 1))} of what is
            left is right, and the model found at least {least((c) => c.recall.low)}.{" "}
            {plural(finishing.checked, "object")} in these pictures{" "}
            {finishing.checked === 1 ? "was" : "were"} checked, {count(finishing.unchecked)} stay as
            marked. {finishing.blind_percent} of 100 pictures still go to people without
            suggestions.
            {unseen.length > 0 &&
              ` No model marked and nobody found: ${listed(unseen.map((c) => c.name))}.`}
          </p>
          {mayFinish && (
            <Button
              variant="primary"
              className="w-full"
              loading={finish.isPending || isRunning(finishes)}
              disabled={isBusy}
              onClick={() => finish.mutate({ params })}
            >
              Finish {plural(finishing.pictures, "picture")} without opening{" "}
              {finishing.pictures === 1 ? "it" : "them"}
            </Button>
          )}
        </>
      ) : (
        !finishing.never &&
        !finishing.is_ready && (
          <p className="num text-pretty">
            {there} of {plural(seen.length, "class", "classes")} {there === 1 ? "reaches" : "reach"}{" "}
            it, right and found. When all do, the rest can be finished without opening it.
          </p>
        )
      )}
      {finishing.finished > 0 && (
        <div className="space-y-2">
          <p className="num text-pretty">
            <Link
              to={tasksAt(project.id, { finished: "model" })}
              className="underline underline-offset-3"
            >
              {plural(finishing.finished, "picture")}
            </Link>{" "}
            {finishing.finished === 1 ? "was" : "were"} finished without opening{" "}
            {finishing.finished === 1 ? "it" : "them"}.
          </p>
          {mayFinish && (
            <Button
              size="sm"
              loading={reopen.isPending || isRunning(reopens)}
              disabled={isBusy}
              onClick={() =>
                reopen.mutate({
                  params,
                  body: { action: "reopen", filter: { finished_by_model: true, origin: CHECKED } },
                })
              }
            >
              Open {finishing.finished === 1 ? "it" : "them"} again
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

const percentOf = (share: number) => `${Math.round(share * 100)}%`;

/** What share has to be right, and found. A manager sets it where the numbers stand. */
function Goal({ goal }: { goal: number }) {
  const project = useProject();
  const save = api.useMutation("patch", "/projects/{project_id}", {
    onSuccess: refreshAll,
    onError: toastError,
  });
  const goals = [...new Set([...GOALS, goal])].sort();
  return (
    <Select
      size="sm"
      className="w-24"
      aria-label="Goal for every class"
      value={String(save.isPending ? save.variables.body.workflow?.object_goal : goal)}
      options={goals.map((g) => ({ value: String(g), label: percentOf(g) }))}
      onChange={(g) =>
        save.mutate({
          params: { path: { project_id: project.id } },
          body: { workflow: { ...project.workflow, object_goal: Number(g) } },
        })
      }
    />
  );
}
