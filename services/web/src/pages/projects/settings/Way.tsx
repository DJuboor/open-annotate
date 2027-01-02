/** The way of a task through a project, drawn, with each number changed where it stands. */
import { ArrowRight, Minus, Plus } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { Link } from "react-router";
import { api, http, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { isRunning, useJob } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { type Project, useProject } from "@/shell/project";
import { confirm, IconButton, Info, Select, Switch, TextButton, toast, toastError } from "@/ui";
import { Amount, Faces } from "../parts";
import { inProject, usePeople, type Worker } from "../people";
import { useCutChoices } from "../tasks/Cut";
import { said } from "../tasks/words";
import { items, NEW_WORKFLOW, type Workflow } from "../workflow";

const MOST = 25;
const MORE = [0, 1, 2, 3, 4]; // people to ask before a reviewer

/** How much of the work goes one way, between nothing and all of it. */
function Way({
  share,
  color,
  off = false,
  children,
  className,
}: {
  share: number;
  color: string;
  off?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "relative flex min-h-18 items-center @max-4xl:min-h-14 @max-4xl:py-3 @max-4xl:pl-9",
        className,
      )}
    >
      {off ? (
        <span
          aria-hidden
          className="absolute inset-x-0 border-line-2 border-t-2 border-dashed @max-4xl:inset-x-auto @max-4xl:inset-y-0 @max-4xl:left-3.5 @max-4xl:border-t-0 @max-4xl:border-l-2"
        />
      ) : (
        <span
          aria-hidden
          className={cn(
            "absolute inset-x-0 h-(--thick) transition-[height,width] duration-200 @max-4xl:inset-x-auto @max-4xl:inset-y-0 @max-4xl:left-[calc(0.9375rem-var(--thick)/2)] @max-4xl:h-auto @max-4xl:w-(--thick)",
            color,
          )}
          style={{ "--thick": `${Math.max(2, Math.round(share * 22))}px` } as CSSProperties}
        />
      )}
      <div className="relative @4xl:mx-auto bg-canvas @4xl:px-4 @max-4xl:min-w-0 @max-4xl:flex-1">
        {children}
      </div>
      {!off && (
        <ArrowRight
          aria-hidden
          className="absolute -right-0.5 size-5 rounded-full bg-canvas text-ink-3 @max-4xl:hidden"
        />
      )}
    </div>
  );
}

function Stop({
  title,
  about,
  people,
  children,
  className,
}: {
  title: string;
  /** Explains the title to whoever points at the sign after it. */
  about?: string;
  people?: Worker[];
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col justify-center rounded-md bg-surface p-4 shadow-card",
        className,
      )}
    >
      <div className="flex items-center gap-1.5">
        <h3 className="font-[620] text-reading">{title}</h3>
        <Info>{about}</Info>
      </div>
      {children}
      {people && people.length > 0 && (
        <Faces
          className="mt-3"
          people={people.slice(0, 5).map((p) => p.user)}
          total={people.length}
        />
      )}
    </div>
  );
}

/** What a change of the rules is for, which is not the work that was submitted before. */
const FROM_NOW = "Saved for work submitted from now on";

/** Asks before fewer people per item finish tasks that wait for more, which Undo does not open. */
async function mayFinish({ id, modality }: Project, people: number): Promise<boolean> {
  const free = async (more: Schemas["TaskFilter"]) => {
    const { data } = await http.POST("/projects/{project_id}/tasks/count", {
      params: { path: { project_id: id } },
      body: { filter: { states: ["todo"], is_gold: false, ...more } },
    });
    return data!.total - data!.in_hands;
  };
  try {
    const [all, fewer] = await Promise.all([free({}), free({ fewer_people_than: people })]);
    if (all <= fewer) return true;
    const who = people === 1 ? "one person" : `${count(people)} people`;
    return await confirm({
      title: `Ask only ${who}?`,
      body: `Enough people have labeled ${items(all - fewer, modality)} already. Each is finished at once or goes to a reviewer, and Undo does not open it again.`,
      action: `Ask only ${who}`,
    });
  } catch (error) {
    toastError(error);
    return false;
  }
}

export function TheWay({
  flow,
  onChange,
}: {
  flow: Workflow;
  onChange: (part: Partial<Workflow>, said?: string) => void;
}) {
  const project = useProject();
  const { people: everybody, isPending } = usePeople(project.id);
  const here = everybody.filter(inProject);
  const labelers = here.filter((p) => p.can("task.annotate"));
  const reviewers = here.filter((p) => p.can("task.review"));
  const { labels_per_item: wanted, review_percent: random, min_agreement: least } = flow;
  const several = wanted > 1;
  const compares = several && least !== null;
  const most = wanted + (compares ? flow.ask_more : 0);

  const counted = (filter: Schemas["TaskFilter"]) => ({
    params: { path: { project_id: project.id } },
    body: { filter },
  });
  const all = api.useQuery(
    "post",
    "/projects/{project_id}/tasks/count",
    counted({ max_agreement: 1, is_gold: false }),
    { enabled: several },
  );
  const below = api.useQuery(
    "post",
    "/projects/{project_id}/tasks/count",
    counted({ disputed_below: least ?? 0, or_settled: true }),
    { enabled: compares, placeholderData: (last) => last },
  );
  // Those that as many people have labeled as can be asked stay with the reviewers.
  const canAskMore = {
    disputed_below: least ?? 0,
    states: ["review" as const],
    fewer_people_than: most,
  };
  const waiting = api.useQuery("post", "/projects/{project_id}/tasks/count", counted(canAskMore), {
    enabled: compares && flow.ask_more > 0,
  });
  // Somebody may have begun alone, and wants to compare now.
  const byFewer = {
    states: ["done" as const],
    min_people: 1,
    fewer_people_than: wanted,
    is_gold: false,
  };
  const finished = api.useQuery("post", "/projects/{project_id}/tasks/count", counted(byFewer), {
    enabled: several,
  });
  const askNow = api.useMutation("post", "/projects/{project_id}/tasks/edit", {
    onSuccess: ({ matched, changed, left }) => {
      toast(
        changed === null
          ? `${plural(matched, "task")} go to more people now. This takes a moment`
          : said("decide_again", changed, left),
      );
      return refresh("/projects/{project_id}", "/projects/{project_id}/tasks/count");
    },
    onError: toastError,
  });
  const asking = useJob(
    askNow.data?.job?.id,
    () => void refresh("/projects/{project_id}", "/projects/{project_id}/tasks/count"),
  );
  const askAboutWaiting = async () => {
    const tasks = plural(waiting.data?.total ?? 0, "task");
    const question = {
      title: `Ask ${plural(flow.ask_more, "more person", "more people")} about ${tasks}?`,
      body: "They leave the queue of the reviewers and can be labeled again. Those that a reviewer has begun stay. If people still disagree, they come back.",
      action: "Ask more people",
    };
    if (await confirm(question))
      askNow.mutate({
        params: { path: { project_id: project.id } },
        body: {
          action: "decide_again",
          filter: canAskMore,
          stage: "annotate",
        },
      });
  };
  const askAboutFinished = async () => {
    const { total } = finished.data!;
    const question = {
      title: `Ask more people about ${total === 1 ? "the finished task" : `the ${count(total)} finished tasks`}?`,
      body: `${total === 1 ? "It is" : "They are"} open again until ${count(wanted)} people have labeled ${total === 1 ? "it" : "each"}. What others submitted stays as it is, and nobody sees it while they label.`,
      action: "Ask more people",
    };
    if (await confirm(question))
      askNow.mutate({
        params: { path: { project_id: project.id } },
        body: { action: "reopen", filter: byFewer, stage: "annotate" },
      });
  };
  const total = compares ? (all.data?.total ?? 0) : 0;
  const parted = total ? (below.data?.total ?? 0) / total : 0;
  const toReview = parted + (1 - parted) * (random / 100);
  const people = async (n: number) => {
    if (n < wanted && !(await mayFinish(project, n))) return;
    const { todo } = project.progress;
    onChange(
      { labels_per_item: n },
      `${n === 1 ? "One person labels" : `${count(n)} people label`} each item from now on${
        todo ? `, also in the ${plural(todo, "open task")}` : ""
      }. Labels are kept`,
    );
  };
  const needsReviewer = random > 0 || compares;
  const canCut = useCan("data.read") && project.modality === "image";
  const large = useCutChoices(project.id, { filter: {} }, canCut).data?.large ?? [];
  const cannotShare = large.length > 0 && large.length < Math.max(labelers.length, wanted);

  return (
    <div className="@container">
      <div className="grid @4xl:grid-cols-[12rem_minmax(0,1fr)_11.5rem_2.5rem_9rem] @4xl:grid-rows-[repeat(3,auto)]">
        <Stop
          title={flow.talk ? "Talk" : "Labeled"}
          about={
            flow.talk
              ? "One person holds each conversation."
              : several
                ? "They do not see each other’s work."
                : undefined
          }
          people={labelers}
          className="@4xl:row-span-3"
        >
          <div className={cn("mt-2 flex items-center gap-1", flow.talk && "hidden")}>
            <IconButton
              icon={Minus}
              label="One person less"
              disabled={wanted <= 1}
              onClick={() => void people(wanted - 1)}
            />
            <Amount
              aria-label="People per item"
              className="w-14 px-1 text-center font-[640]"
              min={1}
              max={MOST}
              value={wanted}
              onChange={(n) => void people(n)}
            />
            <IconButton
              icon={Plus}
              label="One person more"
              disabled={wanted >= MOST}
              onClick={() => void people(wanted + 1)}
            />
          </div>
          <p className={cn("mt-1.5 text-ink-3 text-small", flow.talk && "hidden")}>
            {several ? "people per item" : "person per item"}
          </p>
          {several && (finished.data?.total ?? 0) > 0 && (
            <TextButton
              className="mt-1 text-left pointer-coarse:py-2.5"
              disabled={askNow.isPending || isRunning(asking)}
              onClick={() => void askAboutFinished()}
            >
              Ask about {count(finished.data!.total)} finished
            </TextButton>
          )}
          {cannotShare && (
            <p className="mt-2 text-small">
              <Link
                to={`/projects/${project.id}/tasks?cut=${large.join()}`}
                className="mr-1 underline underline-offset-3"
              >
                Cut {plural(large.length, "large picture")}
              </Link>
              <Info>Each is one task, so people can share its work only in pieces.</Info>
            </p>
          )}
          {!isPending && labelers.length < most && (
            <p className="mt-2 text-small text-warn">
              {labelers.length ? `Only ${count(labelers.length)}` : "Nobody"} can label
              {labelers.length >= wanted && `, ${count(most)} are needed when they disagree`}.{" "}
              <Link to="../people" className="underline underline-offset-3">
                Add people
              </Link>
            </p>
          )}
        </Stop>
        <Way
          share={parted}
          color="bg-need"
          off={!compares}
          className={flow.talk ? "invisible @max-4xl:hidden" : undefined}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-body">
            <Switch
              aria-label="Review disagreements"
              checked={least !== null}
              onChange={(on) =>
                onChange({ min_agreement: on ? NEW_WORKFLOW.min_agreement : null }, FROM_NOW)
              }
            />
            <span className={several ? undefined : "text-ink-3"}>
              {least === null ? "Review disagreements" : "Agreement below"}
            </span>
            {least !== null && (
              <Amount
                aria-label="Agreement below which a reviewer looks, in percent"
                min={1}
                max={100}
                value={Math.round(least * 100)}
                unit="%"
                onChange={(n) => onChange({ min_agreement: n / 100 }, FROM_NOW)}
              />
            )}
            <Info>
              {several
                ? "On the whole, about one question, or about what they marked."
                : "Counts when two or more people label each item."}
            </Info>
          </div>
          {compares && (
            <Select
              aria-label="Who is asked when people disagree"
              size="sm"
              className="mt-2 w-52"
              value={String(flow.ask_more)}
              onChange={(n) =>
                onChange(
                  { ask_more: Number(n) },
                  Number(n)
                    ? `${plural(Number(n), "more person is", "more people are")} asked from now on`
                    : "A reviewer decides from now on",
                )
              }
              options={[...new Set([...MORE, flow.ask_more])]
                .sort((a, b) => a - b)
                .map((n) => ({
                  value: String(n),
                  label: n ? `Ask ${count(n)} more first` : "Reviewer decides",
                }))}
            />
          )}
          {compares && total > 0 && (
            <p className="num mt-1.5 text-ink-3 text-small">
              {count(below.data?.total ?? 0)} of {plural(total, "task")} so far
            </p>
          )}
          {compares && flow.ask_more > 0 && (waiting.data?.total ?? 0) > 0 && (
            <TextButton
              className="mt-1 text-left pointer-coarse:py-2.5"
              disabled={askNow.isPending || isRunning(asking)}
              onClick={() => void askAboutWaiting()}
            >
              Ask about {count(waiting.data!.total)} waiting
            </TextButton>
          )}
        </Way>
        <Stop
          title="Reviewed"
          about={
            needsReviewer
              ? "What a reviewer sends back is labeled again and comes back here."
              : "Only what somebody sends here."
          }
          people={reviewers}
          className="@4xl:row-span-2 @max-4xl:order-1"
        >
          {needsReviewer && !isPending && reviewers.length === 0 && (
            <p className="mt-2 text-small text-warn">
              Nobody here can review.{" "}
              <Link to="../people" className="underline underline-offset-3">
                Add people
              </Link>
            </p>
          )}
        </Stop>
        <div
          aria-hidden
          className={cn(
            "relative @4xl:row-span-2 flex items-center @max-4xl:hidden",
            !needsReviewer && "invisible",
          )}
        >
          <span
            className="absolute inset-x-0 h-(--thick) bg-accent transition-[height] duration-200"
            style={{ "--thick": `${Math.max(2, Math.round(toReview * 22))}px` } as CSSProperties}
          />
        </div>
        <Stop title="Finished" className="@4xl:row-span-3 @max-4xl:order-3">
          <p className="num mt-1 text-body">
            {count(project.progress.done)}
            <span className="text-ink-3"> of {count(project.progress.total)}</span>
          </p>
        </Stop>
        <Way
          share={(1 - parted) * (random / 100)}
          color="bg-accent"
          off={random === 0}
          className="@4xl:col-start-2"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-body">
            <Amount
              aria-label="Share that is reviewed, in percent"
              min={0}
              max={100}
              value={random}
              unit="%"
              onChange={(review_percent) => onChange({ review_percent }, FROM_NOW)}
            />
            <span>at random</span>
            <Info>
              This share of {compares ? "the other" : "all"} tasks goes to a reviewer as well.
            </Info>
          </div>
        </Way>
        <Way
          share={1 - toReview}
          color="bg-line-2"
          off={random === 100}
          className="@4xl:col-span-3 @4xl:col-start-2 @max-4xl:order-2"
        >
          <p className="text-body text-ink-2">
            {random === 100 ? "Nothing without review" : "Without review"}
          </p>
        </Way>
      </div>
    </div>
  );
}
