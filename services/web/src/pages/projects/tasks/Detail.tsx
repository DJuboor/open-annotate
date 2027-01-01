/** One task next to the list: what people said about it, who did what, and what to do now. */
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  PencilLine,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { changeAt, workAt } from "@/editor/addresses";
import { useSeen } from "@/editor/seenAnswers";
import { cn } from "@/lib/cn";
import { count, duration, percent } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Ago,
  Avatar,
  Badge,
  Button,
  ButtonLink,
  confirm,
  IconButton,
  ItemName,
  LoadError,
  Person,
  Sheet,
  Skeleton,
  SoundPlayer,
  StateLabel,
  Swatch,
  Textarea,
  toastError,
  Waiting,
} from "@/ui";
import { Preview } from "../../datasets/preview/Preview";
import { ratioOf } from "../../explore/shape";
import { type TaskRow, tasksChanged, useTasks } from "./data";
import { history, summarize, whenNotGold } from "./words";

type LabelSet = Schemas["LabelSet"];
type Workspace = Schemas["Workspace"];

const HAS: Record<LabelSet["state"], string> = {
  assigned: "Was given it, has not started",
  active: "Has it open",
  submitted: "",
  returned: "Got it back to correct",
  skipped: "Skipped it",
  released: "Let go of it",
};

export function Detail({
  taskId,
  onClose,
  onMove,
  onSimilar,
  batchName,
}: {
  taskId: string;
  onClose: () => void;
  /** To the next or the previous one of the list, where there is one. */
  onMove?: (by: number) => void;
  /** Shows what looks most like an item, where that is known. */
  onSimilar?: (task: TaskRow) => void;
  batchName: (id: string | null) => string | undefined;
}) {
  const manages = useCanInProject("project.manage");
  const reviews = useCanInProject("task.review");
  const labels = useCanInProject("task.annotate");
  const { about, isStale, isGone, error } = useAbout(taskId);
  const { task, sets, events, workspace } = about ?? {};
  const reviewing = task?.state === "review" && reviews;
  const labeling = task?.state === "todo" && labels && !task.is_gold && !workspace?.can_change;
  const key = { group: "Tasks", inSheet: true, repeat: true };
  useShortcuts(
    [
      {
        ...key,
        keys: ["arrowright", "arrowdown", "j"],
        label: "Next task",
        run: () => onMove?.(1),
      },
      {
        ...key,
        keys: ["arrowleft", "arrowup", "k"],
        label: "Previous task",
        run: () => onMove?.(-1),
      },
    ],
    !!onMove,
  );
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={task ? <ItemName name={task.item_key} /> : "Task"}
      actions={
        onMove && (
          <>
            <IconButton
              icon={ChevronLeft}
              label="Previous task"
              keys="arrowleft"
              onClick={() => onMove(-1)}
            />
            <IconButton
              icon={ChevronRight}
              label="Next task"
              keys="arrowright"
              onClick={() => onMove(1)}
            />
          </>
        )
      }
    >
      {error ? (
        <LoadError error={error} retry={() => void tasksChanged()} />
      ) : isGone ? (
        <p className="text-body text-ink-2">This task is no longer in the project.</p>
      ) : !task || !sets || !events || !workspace ? (
        <Waiting>
          <div className="space-y-4">
            <Skeleton className="aspect-4/3 w-full" />
            <Skeleton className="w-2/3" />
            <Skeleton className="w-full" />
            <Skeleton className="w-1/2" />
          </div>
        </Waiting>
      ) : (
        <div className={cn("space-y-7 transition-opacity", isStale && "opacity-60")}>
          <div>
            <Look workspace={workspace} />
            <div className="mt-3 space-y-1.5 text-small">
              <p className="flex flex-wrap items-center gap-2 text-body">
                <StateLabel state={task.state} />
                {manages && task.is_gold && <Badge>Known answer</Badge>}
              </p>
              {task.skip_reason && <p>“{task.skip_reason}”</p>}
              <Facts task={task} batch={batchName(task.batch_id)} />
              <p className="flex flex-wrap gap-2 pt-1.5">
                {reviewing ? (
                  <ButtonLink
                    size="sm"
                    variant="primary"
                    icon={ShieldCheck}
                    to={workAt(task.id, "review")}
                  >
                    Review
                  </ButtonLink>
                ) : labeling ? (
                  <ButtonLink size="sm" icon={PencilLine} to={workAt(task.id, "annotate")}>
                    Label
                  </ButtonLink>
                ) : (
                  <ButtonLink size="sm" icon={Eye} to={`/tasks/${task.id}`}>
                    Look at the labels
                  </ButtonLink>
                )}
                {workspace.can_change && (
                  <ButtonLink size="sm" icon={PencilLine} to={changeAt(task.id)}>
                    Change it again
                  </ButtonLink>
                )}
                {onSimilar && (
                  <Button size="sm" icon={Sparkles} onClick={() => onSimilar(task)}>
                    Find similar
                  </Button>
                )}
              </p>
            </div>
          </div>
          <Part title="Labels">
            {sets.length === 0 ? (
              <p className="text-ink-3 text-small">Nobody has labeled it yet.</p>
            ) : (
              <ul className="divide-y divide-line border-y">
                {sets.map((set) => (
                  <SetOf key={set.assignment_id} set={set} />
                ))}
              </ul>
            )}
            {manages && task.is_gold && <StopMeasuring task={task} />}
          </Part>
          <Comments key={task.id} taskId={task.id} />
          <Part title="History">
            {events.length === 0 ? (
              <p className="text-ink-3 text-small">Nothing has happened yet.</p>
            ) : (
              <ol className="space-y-2.5">
                {history(events, sets).map((e) => (
                  <li key={e.id} className="text-small">
                    <p className="flex gap-3">
                      <span className="min-w-0 flex-1">{e.text}</span>
                      <span className="shrink-0 text-ink-3">
                        <Ago value={e.at} />
                      </span>
                    </p>
                    {e.comment && <p className="mt-0.5 text-ink-2">“{e.comment}”</p>}
                  </li>
                ))}
              </ol>
            )}
          </Part>
        </div>
      )}
    </Sheet>
  );
}

/** The item with the labels on it that count, as large as the panel is wide. */
function Look({
  workspace: { item, annotations, label_schema: schema },
}: {
  workspace: Workspace;
}) {
  const drawn = useMemo(() => ({ labels: annotations, schema }), [annotations, schema]);
  if (item.modality === "audio") {
    return (
      <SoundPlayer recording={{ ...item, sound_url: item.url, duration_ms: item.duration_ms }} />
    );
  }
  return (
    <div
      className="relative max-h-[60vh] w-full overflow-auto rounded-md bg-sunken"
      style={{ aspectRatio: ratioOf([item]) }}
    >
      <Preview key={item.id} small item={item} drawn={drawn} />
    </div>
  );
}

/** Everything about a task. The one before stays until all of it has arrived. */
function useAbout(taskId: string) {
  const project = useProject();
  const path = { params: { path: { task_id: taskId } } };
  const found = useTasks(project.id, { task_id: taskId });
  const sets = api.useQuery("get", "/tasks/{task_id}/labels", path);
  const events = api.useQuery("get", "/tasks/{task_id}/history", path);
  const workspace = api.useQuery("get", "/tasks/{task_id}", path);
  const task = found.data?.pages[0]?.items.find((t) => t.id === taskId);
  const now = task &&
    sets.data &&
    events.data &&
    workspace.data && {
      ...{ task, sets: sets.data, events: events.data },
      workspace: workspace.data,
    };
  const last = useRef(now);
  if (now) last.current = now;
  return {
    about: last.current,
    isStale: !now,
    isGone: !task && !!found.data && !found.isPlaceholderData,
    error: found.error ?? sets.error ?? events.error ?? workspace.error,
  };
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 font-semibold text-body">{title}</h3>
      {children}
    </section>
  );
}

function Facts({ task, batch }: { task: TaskRow; batch?: string }) {
  const facts = [
    task.agreement !== null && `People agree ${percent(task.agreement)}`,
    task.returns > 0 &&
      (task.returns === 1 ? "Sent back once" : `Sent back ${count(task.returns)} times`),
    task.priority !== 0 && `Priority ${task.priority}`,
    batch,
    task.finished_by &&
      (task.finished_by === "Labeled by area"
        ? task.finished_by
        : task.finished_by === "Checked object by object"
          ? "Finished without opening it, after objects were checked one by one"
          : `Finished by the model ${task.finished_by}`),
  ].filter(Boolean);
  return facts.length ? <p className="num text-ink-2">{facts.join(" · ")}</p> : null;
}

function SetOf({ set }: { set: LabelSet }) {
  const project = useProject();
  const { marks, answers } = summarize(set.annotations, project.label_schema);
  const does = set.state === "submitted" && set.stage === "review" ? "Reviewed it" : HAS[set.state];
  const nothing = !marks.length && !answers.length;
  return (
    <li className="space-y-1.5 py-3 text-small">
      <div className="flex items-center gap-2">
        {set.stage === "suggest" ? (
          <span className="truncate font-medium">{set.origin ?? "A model"}</span>
        ) : set.user ? (
          <Person user={set.user} />
        ) : (
          <span className="truncate text-ink-2" title={set.origin ?? undefined}>
            {set.origin ? `From ${set.origin}` : "Name hidden"}
          </span>
        )}
        {set.is_final && <Badge tone="good">Final</Badge>}
        <span className="num ml-auto shrink-0 text-ink-3">
          {set.active_ms > 0 && duration(set.active_ms)}
        </span>
      </div>
      {does && <p className="text-ink-3">{does}</p>}
      {marks.length > 0 && (
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          {marks.map((m) => (
            <span key={m.id} className="inline-flex items-center gap-1.5">
              <Swatch color={m.color ?? "var(--ink-4)"} />
              {m.name} <span className="num text-ink-3">{m.count}</span>
            </span>
          ))}
        </p>
      )}
      {answers.map((a) => (
        <p key={a.id} className="[overflow-wrap:anywhere]">
          <span className="text-ink-3">{a.title}</span>{" "}
          <span dir="auto" className="line-clamp-3 whitespace-pre-wrap">
            {a.text}
          </span>
        </p>
      ))}
      {nothing && set.state === "submitted" && <p className="text-ink-2">Nothing marked</p>}
    </li>
  );
}

function StopMeasuring({ task }: { task: TaskRow }) {
  const clear = api.useMutation("delete", "/tasks/{task_id}/gold", {
    onSuccess: tasksChanged,
    onError: toastError,
  });
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 text-ink-2 text-small">
      <span className="min-w-0 flex-1">
        People get this task to be compared with a known answer. They cannot tell.
      </span>
      <Button
        size="xs"
        loading={clear.isPending}
        onClick={async () => {
          const yes = await confirm({
            title: "Stop measuring people with this task?",
            body: `What people did as a check is deleted. ${whenNotGold(task)}`,
            action: "Stop measuring",
            danger: true,
          });
          if (yes) clear.mutate({ params: { path: { task_id: task.id } } });
        }}
      >
        Make it a normal task
      </Button>
    </div>
  );
}

function Comments({ taskId }: { taskId: string }) {
  const path = { params: { path: { task_id: taskId } } };
  const { data, error } = api.useQuery("get", "/tasks/{task_id}/comments", path);
  useSeen(taskId, data);
  const [text, setText] = useState("");
  const again = () =>
    refresh(
      "/tasks/{task_id}/comments",
      "/projects/{project_id}/tasks/query",
      "/projects/{project_id}/attention",
    );
  const add = api.useMutation("post", "/tasks/{task_id}/comments", {
    onSuccess: () => {
      setText("");
      return again();
    },
    onError: toastError,
  });
  const resolve = api.useMutation("patch", "/comments/{comment_id}", {
    onSuccess: again,
    onError: toastError,
  });
  const send = () => text.trim() && add.mutate({ ...path, body: { body: text.trim() } });
  if (error) return <LoadError error={error} />;
  return (
    <Part title="Comments">
      <ul className="space-y-3">
        {data?.map((c) => (
          <li key={c.id} className={cn("flex gap-2.5 text-small", c.resolved_at && "opacity-60")}>
            <Avatar name={c.author?.name ?? "?"} size="sm" />
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2">
                <span className="truncate font-medium">{c.author?.name ?? "Somebody"}</span>
                <span className="text-ink-3">
                  <Ago value={c.created_at} />
                </span>
                <span className="ml-auto">
                  <IconButton
                    size="xs"
                    icon={c.resolved_at ? RotateCcw : Check}
                    label={c.resolved_at ? "Open again" : "Resolve"}
                    disabled={resolve.isPending}
                    onClick={() =>
                      resolve.mutate({
                        params: { path: { comment_id: c.id } },
                        body: { resolved: !c.resolved_at },
                      })
                    }
                  />
                </span>
              </p>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{c.body}</p>
            </div>
          </li>
        ))}
      </ul>
      <form
        className="mt-3 space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <Textarea
          rows={2}
          aria-label="New comment"
          placeholder="Comment. Whoever has this task sees it."
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
            e.preventDefault();
            send();
          }}
        />
        {text.trim() && (
          <Button type="submit" size="sm" variant="primary" loading={add.isPending}>
            Comment
          </Button>
        )}
      </form>
    </Part>
  );
}
