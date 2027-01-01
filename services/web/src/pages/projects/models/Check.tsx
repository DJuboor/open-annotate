/** What a model finished here, whether it still does as well as it was measured, and taking it back. */
import { Link } from "react-router";
import { api, refresh } from "@/api/client";
import { count, date, plural } from "@/lib/format";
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
      ? ` People agree with each other in only ${ofHundred(people.share)} of 100.`
      : "";
  const seen = `People gave the same answers to ${count(check.agreed)} of ${count(check.compared)}`;
  const says = {
    none: "Nobody has checked any of its work yet, so all you know is what you measured before.",
    holds: `${seen} that they checked, which is surely at least ${atLeast(check.low)} of 100. It keeps up what you asked for.`,
    few: `${seen} that they checked. That looks right, but it is too few to be sure of ${ofHundred(wanted)} of 100.`,
    doubt: `${seen} that they checked. That is less than the ${ofHundred(wanted)} of 100 you asked for.${hard} With so few it can be chance, so let people check more before you go on.`,
    below: `${seen} that they checked. That is at most ${ofHundred(check.high)} of 100, and you asked for ${ofHundred(wanted)}.${hard} Do not let it finish more. Take back what it finished, or look below at what goes wrong.`,
  }[state];
  const facts = (
    <>
      <p>{says}</p>
      <p className="mt-1 text-ink-3">
        Since {date(check.since)}, at {sure(check.min_confidence)} sure or more.{" "}
        {check.waiting > 0
          ? `${plural(check.waiting, "more item")} ${check.waiting === 1 ? "is" : "are"} kept for people to check.`
          : "No item is waiting to be checked."}
      </p>
    </>
  );
  const title =
    state === "below"
      ? "The model no longer reaches your goal"
      : `It finished ${items(found.finished, project.modality)} without a person`;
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
