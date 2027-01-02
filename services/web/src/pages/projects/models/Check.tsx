/** What a model finished here, whether it still does as well as it was measured, and taking it back. */
import { Link } from "react-router";
import { api, refresh } from "@/api/client";
import { count, date } from "@/lib/format";
import { isRunning, useJob } from "@/shell/Jobs";
import { useProject } from "@/shell/project";
import { Button, Notice, StateGlyph, toastError } from "@/ui";
import { tasksAt } from "../parts";
import { items } from "../workflow";
import { atLeast, type FirstPass, isFalling, ofHundred, sure } from "./words";

const CHANGED = ["/projects/{project_id}/first-pass", "/projects/{project_id}"] as const;

export function Check({
  found,
  goal,
  isBusy,
}: {
  found: FirstPass;
  goal: number;
  isBusy: boolean;
}) {
  const project = useProject();
  const undo = api.useMutation("post", "/projects/{project_id}/tasks/edit", {
    onSuccess: () => refresh("/orgs/{org_id}/jobs", ...CHANGED),
    onError: toastError,
  });
  const undoing = useJob(undo.data?.job?.id, () => refresh(...CHANGED));
  const { check } = found;
  if (!check) return null;
  const wanted = check.goal ?? goal;
  const share = check.compared ? check.agreed / check.compared : null;
  const state =
    share === null
      ? "none"
      : isFalling(check)
        ? "below"
        : check.low >= wanted
          ? "holds"
          : share < wanted
            ? "doubt"
            : "few";
  const people = found.judged?.whole.people;
  const hard =
    people && people.high < wanted
      ? ` People agree with each other in ${ofHundred(people.share)} of 100.`
      : "";
  const seen = `${count(check.agreed)} of ${count(check.compared)} checked answers were right`;
  const says = {
    none: "Nobody has checked its work yet",
    holds: `${seen}, surely at least ${atLeast(check.low)}%`,
    few: `${seen}, too few to be sure of ${ofHundred(wanted)}%`,
    doubt: `${seen}. You asked for ${ofHundred(wanted)}%, but it can still be chance.${hard} Let people check more.`,
    below: `${seen}, at most ${ofHundred(check.high)}%. You asked for ${ofHundred(wanted)}%.${hard} Take back what it finished.`,
  }[state];
  const facts = (
    <>
      <p>{says}</p>
      <p className="mt-1 text-ink-3">
        Since {date(check.since)}, from {sure(check.min_confidence)} sure on
        {check.waiting > 0 && `, ${count(check.waiting)} more to check`}
      </p>
    </>
  );
  const title =
    state === "below"
      ? "Below your goal"
      : `Finished ${items(found.finished, project.modality)} by itself`;
  const back = (
    <Button
      size="sm"
      loading={undo.isPending || isRunning(undoing)}
      disabled={isBusy}
      onClick={() =>
        undo.mutate({
          params: { path: { project_id: project.id } },
          body: {
            action: "reopen",
            filter: { finished_by_model: true, origin: found.origin },
          },
        })
      }
    >
      Take back {items(found.finished, project.modality)}
    </Button>
  );
  if (state === "below" || state === "doubt") {
    return (
      <Notice tone={state === "below" ? "bad" : "warn"} title={title} action={back}>
        {facts}
      </Notice>
    );
  }
  return (
    <section className="flex flex-wrap items-start gap-x-8 gap-y-3 border-y py-5">
      <div className="min-w-[min(100%,20rem)] flex-1">
        <h2 className="flex items-center gap-2 font-[620] text-heading">
          <StateGlyph state="done" />
          <Link
            to={tasksAt(project.id, { finished: "model" })}
            className="underline-offset-3 hover:underline"
          >
            {title}
          </Link>
        </h2>
        <div className="mt-1 max-w-[76ch] text-body text-ink-2">{facts}</div>
      </div>
      {back}
    </section>
  );
}
