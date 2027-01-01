/** What everybody's answers together say where the final labels differ, and a button to use it. */
import { useState } from "react";
import { Link } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, firstName, plural } from "@/lib/format";
import { isRunning, JobProgress, useJob } from "@/shell/Jobs";
import { useCanInProject, useProject } from "@/shell/project";
import { Ago, Button, ItemName, Section, Select, Skeleton, Thumb, toast, toastError } from "@/ui";
import { whileCounting } from "./shared";

type Answer = Schemas["CombinedAnswer"];
type Level = Schemas["CombinedLevel"];
type Used = Schemas["CombinedUse"];

const USUAL = 0.95;
/** Of each task so many answers are written out. */
const MOST = 2;

/** What changes when answers are used or taken back. */
const CHANGED = [
  "/orgs/{org_id}/jobs",
  "/projects/{project_id}",
  "/projects/{project_id}/combined",
  "/projects/{project_id}/differences",
  "/projects/{project_id}/quality",
  "/projects/{project_id}/stats",
  "/projects/{project_id}/tasks/query",
  "/tasks/{task_id}",
  "/tasks/{task_id}/history",
  "/tasks/{task_id}/labels",
] as const;

export function useCombined() {
  const { id } = useProject();
  return api.useQuery(
    "get",
    "/projects/{project_id}/combined",
    { params: { path: { project_id: id } } },
    whileCounting,
  );
}

export function Combined() {
  const { id } = useProject();
  const canManage = useCanInProject("project.manage");
  const { data } = useCombined();
  const [sure, setSure] = useState(USUAL);
  const changed = { onSuccess: () => refresh(...CHANGED), onError: toastError };
  const use = api.useMutation("post", "/projects/{project_id}/combined/use", changed);
  const undo = api.useMutation("post", "/projects/{project_id}/combined/undo", changed);
  const followed = useJob(data?.job?.id, (ended) => {
    const left = Number(ended.result?.left ?? 0);
    if (left) toast(`${plural(left, "task")} stayed as before: something else is missing there.`);
    if (ended.state === "failed")
      toast(ended.error ?? "That did not work. Try it again.", undefined, "bad");
    refresh(...CHANGED);
  });
  if (!data?.tasks && !data?.used) return null;
  const params = { path: { project_id: id } };
  const job = data.job && (followed ?? data.job);
  const isBusy = isRunning(job) || use.isPending || undo.isPending;
  const level = data.levels.find((l) => l.sure === sure);
  const examples = level?.examples.flatMap((i) => data.examples.find((e) => e.task.id === i) ?? []);
  const isCounting = !data.computed_at;
  return (
    <Section
      title="Everybody's answers together"
      description="Each question decided by all who answered it. Whoever is more often right about an answer counts more, which follows from the answers of everybody and from gold tasks."
    >
      {isCounting ? (
        <Skeleton className="h-6 w-full max-w-xl" />
      ) : (
        level && (
          <p className="max-w-[60ch] text-pretty text-heading">
            <Effect level={level} answers={data.answers} waiting={data.waiting} />
          </p>
        )
      )}
      {canManage && level && data.tasks > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-x-2.5 gap-y-3 text-body">
          <span>Answers that are at least</span>
          <Select
            aria-label="How sure answers have to be"
            className="w-28"
            value={String(sure)}
            onChange={(v) => setSure(Number(v))}
            options={data.levels.map((l) => ({
              value: String(l.sure),
              label: `${Math.round(l.sure * 100)}% sure`,
            }))}
          />
          <Button
            variant="primary"
            loading={use.isPending}
            disabled={isBusy || isCounting || data.refreshing || !(level.changed + level.settled)}
            onClick={() => use.mutate({ params, body: { sure: sure as Schemas["UseIn"]["sure"] } })}
          >
            Make them final
          </Button>
        </div>
      )}
      {isRunning(job) && job && <JobProgress job={job} className="mt-5 max-w-md" />}
      {data.used && !isRunning(job) && (
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 text-body">
          <p className="text-pretty">
            <WasUsed of={data.used} />
          </p>
          {canManage && (
            <Button
              size="sm"
              loading={undo.isPending}
              disabled={isBusy}
              onClick={() => undo.mutate({ params })}
            >
              Undo
            </Button>
          )}
        </div>
      )}
      {!!examples?.length && (
        <ul className="-mx-3 mt-5 grid gap-x-8 lg:grid-cols-2">
          {examples.map((e) => (
            <Example key={e.task.id} of={e} sure={sure} />
          ))}
        </ul>
      )}
      <p className="mt-4 max-w-[80ch] text-pretty text-caption text-ink-3">
        What a reviewer decided stays. <Stays />
      </p>
    </Section>
  );
}

/** What using a level does, in one sentence. */
function Effect({ level, answers, waiting }: { level: Level; answers: number; waiting: number }) {
  const Amount = ({ children }: { children: string }) => (
    <strong className="num font-[620]">{children}</strong>
  );
  const settles = waiting > 0 && (
    <>
      <Amount>{count(level.settled)}</Amount> of the {plural(waiting, "task")} that{" "}
      {waiting === 1 ? "waits" : "wait"} for a review
    </>
  );
  if (!level.changed && !level.settled)
    return (
      <>
        Nothing would change: what people disagree about is not {Math.round(level.sure * 100)}%
        sure.
      </>
    );
  if (!answers) return <>It would settle {settles}.</>;
  return (
    <>
      It would change{" "}
      {level.answers ? (
        <>
          <Amount>{count(level.answers)}</Amount> of {plural(answers, "final answer")}
        </>
      ) : (
        "no final answer"
      )}
      {settles && <>, and settle {settles}</>}.
    </>
  );
}

function WasUsed({ of: u }: { of: Used }) {
  const did = [
    u.changed && `changed ${plural(u.changed, "finished task")}`,
    u.settled && `settled ${plural(u.settled, "task")} that waited for a review`,
  ].filter(Boolean);
  return (
    <>
      Everybody's answers {did.join(" and ")}. Used by {u.user?.name ?? "somebody who has left"}{" "}
      <Ago value={u.at} />.
    </>
  );
}

/** Which labels are not combined, where a project has such. */
function Stays() {
  const { label_schema: schema } = useProject();
  const types = new Set(schema.questions?.map((q) => q.type));
  const kinds = [
    (schema.classes?.length || schema.relations?.length) && "what people mark",
    types.has("number") && "numbers",
    types.has("ranking") && "rankings",
    types.has("text") && "written answers",
  ].filter((k) => typeof k === "string");
  if (!kinds.length) return null;
  const all = new Intl.ListFormat("en").format(kinds);
  return (
    <>
      {all[0]!.toUpperCase() + all.slice(1)} are not combined: these stay as the one person gave
      them who agrees most with the others.
      {(kinds.length > 1 || !types.has("text")) &&
        ` Where people disagree about ${types.has("text") ? "more than written answers" : "them"}, the task goes on waiting for a review.`}
    </>
  );
}

function Example({
  of: { task, answers: all },
  sure,
}: {
  of: Schemas["CombinedTask"];
  sure: number;
}) {
  // A task may have more that is less sure, which stays.
  const answers = all.filter((a) => a.sure >= sure);
  const { modality } = useProject();
  return (
    <li className="group relative grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-4 rounded-md px-3 py-4 hover:bg-hover sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-x-5">
      <Thumb item={{ ...task, modality }} className="aspect-[4/3] w-full rounded-md" />
      <div className="min-w-0">
        <p className="text-small">
          <Link
            to={`/tasks/${task.id}`}
            className="font-[560] after:absolute after:inset-0 group-hover:underline"
          >
            <ItemName name={task.item_key} />
          </Link>
        </p>
        {answers.slice(0, MOST).map((a) => (
          <SideBySide key={`${a.question_id}${a.target}`} of={a} />
        ))}
        {answers.length > MOST && (
          <p className="mt-2 text-ink-3 text-small">
            and {plural(answers.length - MOST, "more answer")}
          </p>
        )}
      </div>
    </li>
  );
}

/** Rounded down, because nothing is ever 100% sure. */
const howSure = (sure: number) => `${Math.min(99, Math.floor(sure * 100))}% sure`;

function SideBySide({ of: a }: { of: Answer }) {
  const { label_schema: schema } = useProject();
  const isOnly = schema.questions?.length === 1 && !a.target;
  const said = a.said.toSorted((x, y) =>
    (x.user?.name ?? x.text).localeCompare(y.user?.name ?? y.text),
  );
  return (
    <div className="mt-1.5 not-first-of-type:mt-3.5">
      {!isOnly && <p className="text-ink-3 text-small">{a.title}</p>}
      <p className="flex flex-wrap items-baseline gap-x-2.5 [overflow-wrap:anywhere]">
        <strong className="font-[620] text-body">{a.text}</strong>
        <span className="num text-ink-3 text-small">
          {howSure(a.sure)}
          {a.now !== null && `, final now: ${a.now}`}
        </span>
      </p>
      <dl className="mt-1.5 grid gap-x-4 gap-y-0.5 text-small sm:grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] sm:gap-y-2">
        {said.map((s, i) => (
          <div key={s.user?.id ?? i} className="max-sm:flex max-sm:gap-3">
            <dt className="truncate text-ink-3 max-sm:w-16 max-sm:shrink-0 sm:text-caption">
              {s.user ? firstName(s.user.name) : `Person ${i + 1}`}
            </dt>
            <dd className={cn("min-w-0 [overflow-wrap:anywhere]", !s.agrees && "text-bad")}>
              {s.text}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
