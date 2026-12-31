/**
 * What a manager does with the chosen tasks. Every action says beforehand how many of them it
 * will change, because "Reopen" on 300 tasks of which 12 are done is not what people expect.
 */
import { ArrowUpDown, Ellipsis, Undo2, UserPen, UserPlus } from "lucide-react";
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useCan } from "@/shell/me";
import { useProject } from "@/shell/project";
import {
  Button,
  confirm,
  Dialog,
  Field,
  Input,
  Menu,
  OptionList,
  Person,
  Popover,
  Segmented,
  Select,
  Spinner,
  Textarea,
  toast,
  toastError,
  toggled,
} from "@/ui";
import { Amount } from "../parts";
import { inProject, usePeople, type Worker, wordsOf } from "../people";
import { Cut, useCutChoices } from "./Cut";
import { type TasksChosen, tasksChanged, useTaskCounts } from "./data";
import { said, shares, whenReopened, whenSkipped } from "./words";

type Edit = Omit<Schemas["TasksEdit"], "task_ids" | "filter">;
type Batch = Schemas["BatchOut"];
type Job = Schemas["JobOut"];

export function Actions({
  chosen,
  holder,
  batches,
  onJob,
  onDone,
}: {
  chosen: TasksChosen;
  /** The list shows the work of one person, so taking back is meant for that person alone. */
  holder?: Schemas["UserRef"];
  batches: Batch[];
  /** The change is so large that it runs in the background. */
  onJob: (job: Job, action: Edit["action"] | "cut") => void;
  onDone: () => void;
}) {
  const project = useProject();
  const { data: n } = useTaskCounts(project.id, chosen);
  const wanted = project.workflow.labels_per_item ?? 1;
  const short: Schemas["TaskFilter"] = { states: ["done"], fewer_people_than: wanted };
  const { data: finishedByFewer } = useTaskCounts(
    project.id,
    { ...chosen, filter: { ...chosen.filter, ...short } },
    wanted > 1 && !!n?.done,
  );
  const [asking, setAsking] = useState<"skip" | "review" | "reopen" | "return" | "cut" | null>(
    null,
  );
  const canAdd = useCan("data.read") && project.modality === "image";
  const { data: cuts } = useCutChoices(project.id, chosen, canAdd);
  const large = Math.max(0, ...(cuts?.sizes.map((s) => s.pictures) ?? []));
  const edit = api.useMutation("post", "/projects/{project_id}/tasks/edit", {
    onSuccess: async ({ changed, left, job }, { body }) => {
      if (job) onJob(job, body.action);
      else toast(said(body.action, changed ?? 0, left));
      onDone();
      await tasksChanged();
    },
    onError: toastError,
  });
  if (!n) return <span className="px-2 text-ink-3 text-small">Counting…</span>;

  const run = (change: Edit) =>
    edit.mutate({
      params: { path: { project_id: project.id } },
      body: { ...chosen, ...change },
    });
  const ask = async (change: Edit, question: Parameters<typeof confirm>[0]) => {
    if (await confirm(question)) run(change);
  };
  const open = n.todo + n.review;
  const closed = n.done + n.skipped;
  const all = n.total + n.gold;
  const others = batches
    .filter((b) => b.id !== chosen.filter?.batch_id)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (edit.isPending)
    return (
      <span className="inline-flex h-8 items-center gap-2 px-2 text-ink-2 text-small">
        <Spinner className="size-4" />
        Changing them…
      </span>
    );
  return (
    <>
      {n.to_annotate + n.to_review > 0 && (
        <Assign counts={n} onAssign={(e) => run({ action: "assign", ...e })} />
      )}
      {n.in_hands > 0 && (
        <Give
          counts={n}
          holder={holder}
          onGive={(user_ids) =>
            run({ action: "give", user_ids, from_user_ids: holder && [holder.id] })
          }
        />
      )}
      {n.in_hands > 0 && (
        <Button
          size="sm"
          icon={Undo2}
          onClick={() =>
            ask(
              { action: "unassign", user_ids: holder && [holder.id] },
              {
                title: holder
                  ? `Take these tasks back from ${holder.name}?`
                  : `Take back ${plural(n.in_hands, "task")}?`,
                body: `${holder ? "Other people can get them then." : "Whoever has them open or was given them lets go of them."} Labels that were started are kept for when the same person gets the task again.`,
                action: "Take back",
              },
            )
          }
        >
          Take back
          {!holder && <span className="num text-ink-3">{count(n.in_hands)}</span>}
        </Button>
      )}
      {open > 0 && (
        <Priority total={open} onChange={(priority) => run({ action: "prioritize", priority })} />
      )}
      <Menu
        side="top"
        trigger={
          <Button size="sm" icon={Ellipsis}>
            More
          </Button>
        }
        items={[
          closed > 0 && {
            label: `Open ${count(closed)} again…`,
            onSelect: () => setAsking("reopen"),
          },
          n.done > 0 && {
            label: `Send ${count(n.done)} to review…`,
            onSelect: () => setAsking("review"),
          },
          n.review > 0 && {
            label: `Send ${count(n.review)} back…`,
            onSelect: () => setAsking("return"),
          },
          n.review > 0 && {
            label: `Accept ${count(n.review)} without review…`,
            onSelect: () =>
              ask(
                { action: "accept" },
                {
                  title: `Accept ${plural(n.review, "task")} without review?`,
                  body: "Their labels become final. Where several people labeled a task, the labels that agree most with the others are kept.",
                  action: "Accept",
                },
              ),
          },
          open > 0 && {
            label: `Skip ${count(open)}…`,
            onSelect: () => setAsking("skip"),
          },
          "line",
          batches.length > 1 && {
            label: "Move to batch",
            items: others.map((b) => ({
              label: b.name,
              onSelect: () => run({ action: "move", batch_id: b.id }),
            })),
          },
          large > 0 && {
            label: all > 1 ? `Cut ${count(large)} into pieces…` : "Cut into pieces…",
            onSelect: () => setAsking("cut"),
          },
          n.done > 0 && {
            label: `Measure people with ${count(n.done)}…`,
            onSelect: () =>
              ask(
                { action: "make_gold" },
                {
                  title: `Measure people with ${plural(n.done, "finished task")}?`,
                  body: "The final labels become the known answer. People get such a task like any other and are compared with the answer. It leaves the numbers and exports of the project.",
                  action: "Use as known answers",
                },
              ),
          },
          "line",
          {
            label: `Remove ${count(all)} from the project…`,
            danger: true,
            onSelect: () =>
              ask(
                { action: "remove" },
                {
                  title: `Remove ${plural(all, "task")} from ${project.name}?`,
                  body: `Everything people labeled on ${all === 1 ? "it" : "them"} is deleted${n.done ? `, also on the ${count(n.done)} that are done` : ""}. The data stays in its dataset.`,
                  action: "Remove",
                  danger: true,
                  typed: all > 200 ? project.name : undefined,
                },
              ),
          },
        ]}
      />
      {asking === "skip" && (
        <Skip
          total={open}
          inReview={n.review}
          onClose={() => setAsking(null)}
          onSkip={(reason) => {
            setAsking(null);
            run({ action: "skip", reason });
          }}
        />
      )}
      {asking === "reopen" && (
        <Reopen
          total={closed}
          description={whenReopened(n.done, n.skipped, wanted, finishedByFewer?.done ?? 0)}
          onClose={() => setAsking(null)}
          onReopen={(reason) => {
            setAsking(null);
            run({ action: "reopen", reason: reason || null });
          }}
        />
      )}
      {asking === "review" && (
        <ToReview
          total={n.done}
          onClose={() => setAsking(null)}
          onSend={(limit) => {
            setAsking(null);
            run({ action: "send_to_review", limit });
          }}
        />
      )}
      {asking === "cut" && (
        <Cut
          chosen={chosen}
          onClose={() => setAsking(null)}
          onJob={(job) => {
            setAsking(null);
            onJob(job, "cut");
            onDone();
          }}
        />
      )}
      {asking === "return" && (
        <Return
          total={n.review}
          labelers={n.labelers ?? []}
          onClose={() => setAsking(null)}
          onReturn={(change) => {
            setAsking(null);
            run({ action: "return", ...change });
          }}
        />
      )}
    </>
  );
}

function Assign({
  counts,
  onAssign,
}: {
  counts: Schemas["TaskCounts"];
  onAssign: (edit: { user_ids: string[]; stage: "annotate" | "review"; limit?: number }) => void;
}) {
  const project = useProject();
  const { people } = usePeople(project.id);
  const [open, setOpen] = useState(false);
  const [picked, setStage] = useState<"annotate" | "review" | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const stage = picked ?? (counts.to_annotate > 0 ? "annotate" : "review");
  const free = stage === "annotate" ? counts.to_annotate : counts.to_review;
  const [wanted, setWanted] = useState<number | null>(null);
  const tasks = Math.min(wanted ?? free, free);
  const able = people.filter(
    (p) => inProject(p) && p.can(stage === "annotate" ? "task.annotate" : "task.review"),
  );
  const given = chosen.filter((id) => able.some((p) => p.user.id === id));
  const places = stage === "annotate" ? counts.annotate_places / Math.max(free, 1) : 1;
  return (
    <Popover
      side="top"
      open={open}
      onOpenChange={setOpen}
      className="w-80 p-0"
      trigger={
        <Button size="sm" icon={UserPlus}>
          Assign
        </Button>
      }
    >
      {counts.to_annotate > 0 && counts.to_review > 0 && (
        <div className="border-b p-2">
          <Segmented
            aria-label="What they should do"
            size="xs"
            value={stage}
            onChange={setStage}
            options={[
              { value: "annotate", label: `Label ${count(counts.to_annotate)}` },
              { value: "review", label: `Review ${count(counts.to_review)}` },
            ]}
          />
        </div>
      )}
      <Team people={able} chosen={given} onChange={setChosen} />
      <div className="space-y-2 border-t p-3">
        {free > 1 && (
          <div className="flex items-center gap-2 text-small">
            <Amount
              live
              aria-label="How many tasks"
              min={1}
              max={free}
              value={tasks}
              onChange={setWanted}
            />
            <span className="num text-ink-2">of {plural(free, "free task")}</span>
          </div>
        )}
        <p className="num text-ink-2 text-small">
          {given.length === 0 ? CHOOSE : shares(tasks, places, given.length)}
        </p>
        <Button
          variant="primary"
          size="sm"
          className="w-full"
          disabled={!given.length}
          onClick={() => {
            setOpen(false);
            onAssign({ user_ids: given, stage, limit: tasks < free ? tasks : undefined });
          }}
        >
          Assign {plural(tasks, "task")}
        </Button>
      </div>
    </Popover>
  );
}

const CHOOSE = "Choose one or more people. The tasks are spread evenly over them.";

/** The people who can get the tasks, with how much they have open already. */
function Team({
  people,
  chosen,
  onChange,
}: {
  people: Worker[];
  chosen: string[];
  onChange: (chosen: string[]) => void;
}) {
  const hasTeams = people.some((p) => p.team);
  return (
    <OptionList
      autoFocus
      stays
      className="max-h-72"
      placeholder={hasTeams ? "Name, email or team" : "Name or email"}
      empty={
        people.length
          ? "Nobody found"
          : "Nobody in this project can do that. Add people in its settings."
      }
      chosen={new Set(chosen)}
      onPick={(id) => onChange(toggled(chosen, id))}
      options={people.map((p) => ({
        value: p.user.id,
        text: wordsOf(p),
        label: <Person user={p.user} />,
        note: [p.team, p.member?.open_tasks && `${count(p.member.open_tasks)} open`]
          .filter(Boolean)
          .join(" · "),
      }))}
    />
  );
}

/** Takes tasks from whoever has them and hands them to others. */
function Give({
  counts,
  holder,
  onGive,
}: {
  counts: Schemas["TaskCounts"];
  holder?: Schemas["UserRef"];
  onGive: (userIds: string[]) => void;
}) {
  const { people } = usePeople(useProject().id);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const { in_hands: tasks, reviews_in_hands: reviews } = counts;
  const able = people.filter(
    (p) =>
      inProject(p) &&
      p.user.id !== holder?.id &&
      ((tasks > reviews && p.can("task.annotate")) || (reviews > 0 && p.can("task.review"))),
  );
  return (
    <Popover
      side="top"
      open={open}
      onOpenChange={setOpen}
      className="w-80 p-0"
      trigger={
        <Button size="sm" icon={UserPen}>
          Give to somebody else
        </Button>
      }
    >
      <Team people={able} chosen={chosen} onChange={setChosen} />
      <div className="space-y-2 border-t p-3">
        <p className="num text-ink-2 text-small">
          {chosen.length === 0 ? CHOOSE : shares(tasks, 1, chosen.length)}
        </p>
        <Button
          variant="primary"
          size="sm"
          className="w-full"
          disabled={!chosen.length}
          onClick={() => {
            setOpen(false);
            onGive(chosen);
          }}
        >
          Give {plural(tasks, "task")}
        </Button>
      </div>
    </Popover>
  );
}

function Priority({ total, onChange }: { total: number; onChange: (priority: number) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const value = Number(text);
  const valid = text.trim() !== "" && value >= -1000 && value <= 1000;
  return (
    <Popover
      side="top"
      open={open}
      onOpenChange={setOpen}
      className="w-72 p-3"
      trigger={
        <Button size="sm" icon={ArrowUpDown}>
          Priority
        </Button>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          setOpen(false);
          onChange(value);
        }}
      >
        <Field
          label={`Priority of ${plural(total, "task")}`}
          hint="Higher comes first. Normal is 0, and it can be below 0."
        >
          <Input
            autoFocus
            type="number"
            min={-1000}
            max={1000}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" size="sm" disabled={!valid}>
          Set priority
        </Button>
      </form>
    </Popover>
  );
}

function ToReview({
  total,
  onSend,
  onClose,
}: {
  total: number;
  /** Without a number, all of them. */
  onSend: (limit?: number) => void;
  onClose: () => void;
}) {
  const [wanted, setWanted] = useState(total);
  return (
    <Dialog
      open
      onOpenChange={(on) => !on && onClose()}
      title="Send finished tasks to review"
      description="They stop counting as done until a reviewer has accepted them."
      onSubmit={() => onSend(wanted < total ? wanted : undefined)}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary">
            Send {plural(wanted, "task")} to review
          </Button>
        </>
      }
    >
      <p className="text-body leading-10">
        Send{" "}
        <Amount
          live
          aria-label="How many finished tasks"
          min={1}
          max={total}
          value={wanted}
          onChange={setWanted}
        />{" "}
        of {plural(total, "finished task")}
        {wanted < total && ", picked at random"}
      </p>
    </Dialog>
  );
}

function Reopen({
  total,
  description,
  onReopen,
  onClose,
}: {
  total: number;
  description: string;
  onReopen: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const send = () => onReopen(reason.trim());
  return (
    <Dialog
      open
      onOpenChange={(on) => !on && onClose()}
      title={`Open ${plural(total, "task")} again`}
      description={description}
      onSubmit={send}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary">
            Open again
          </Button>
        </>
      }
    >
      <Field label="What needs to change?" optional>
        <Textarea
          autoFocus
          rows={2}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
          }}
        />
      </Field>
    </Dialog>
  );
}

const EVERYBODY = "everybody";

function Return({
  total,
  labelers,
  onReturn,
  onClose,
}: {
  total: number;
  labelers: Schemas["Labeler"][];
  onReturn: (change: { reason: string; user_ids?: string[] }) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [to, setTo] = useState(EVERYBODY);
  const tasks = labelers.find((l) => l.user.id === to)?.tasks ?? total;
  const send = () =>
    reason.trim() &&
    onReturn({ reason: reason.trim(), user_ids: to === EVERYBODY ? undefined : [to] });
  return (
    <Dialog
      open
      onOpenChange={(on) => !on && onClose()}
      title={`Send ${plural(tasks, "task")} back`}
      onSubmit={send}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!reason.trim()}>
            Send {plural(tasks, "task")} back
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <Field label="What needs to change?">
          <Textarea
            autoFocus
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
            }}
          />
        </Field>
        {labelers.length > 1 && (
          <Field label="Whose labels go back?">
            <Select
              value={to}
              onChange={setTo}
              options={[
                { value: EVERYBODY, label: "Everybody who labeled them" },
                ...labelers.map((l) => ({
                  value: l.user.id,
                  label: `${l.user.name}, ${plural(l.tasks, "task")}`,
                })),
              ]}
            />
          </Field>
        )}
      </div>
    </Dialog>
  );
}

function Skip({
  total,
  inReview,
  onSkip,
  onClose,
}: {
  total: number;
  inReview: number;
  onSkip: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Dialog
      open
      onOpenChange={(on) => !on && onClose()}
      title={`Skip ${plural(total, "task")}`}
      description={whenSkipped(total, inReview)}
      onSubmit={() => reason.trim() && onSkip(reason.trim())}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!reason.trim()}>
            Skip {plural(total, "task")}
          </Button>
        </>
      }
    >
      <Field label="Reason">
        <Textarea autoFocus rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Dialog>
  );
}
