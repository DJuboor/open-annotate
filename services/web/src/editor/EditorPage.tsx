/** Opens a task in the editor for its kind of data, and moves on when it is finished. */
import { type ComponentType, lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  type NavigateFunction,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import { ApiError, api, http, isAway, refresh, type Schemas } from "@/api/client";
import { firstName, listed, plural } from "@/lib/format";
import { useProjectQuery } from "@/shell/project";
import { ButtonLink, LoadError, type Modality, toast, toastError, useTitle } from "@/ui";
import { inGroup, workAt } from "./addresses";
import { authorsIn } from "./authors";
import { SessionProvider } from "./context";
import { type EditorActions, EditorActionsProvider } from "./Frame";
import { carryDone, forgetDone, justDid, leaveDone, useDoneHere } from "./JustDone";
import { knownOf } from "./known";
import { recall, waiting, whoIsHere } from "./later";
import { Opening } from "./Opening";
import { closeInstructions } from "./panels/Instructions";
import { isFreshReview, startOf } from "./panels/votes";
import { samePlace } from "./place";
import { QueueEnd } from "./QueueEnd";
import {
  areChosen,
  disputesOf,
  handOver,
  openTask,
  prepareNext,
  stopQueue,
  takeNext,
} from "./queue";
import { hasClass, needsSpeaker, outdated } from "./required";
import { Review } from "./review/review";
import { say } from "./say";
import { EditorSession, type EditorState } from "./session";
import type { LabelProblem, Stage, Workspace } from "./types";

/** The editor for each kind of data. */
export const EDITORS: Record<Modality, ComponentType> = {
  image: lazy(() => import("./image/ImageEditor")),
  video: lazy(() => import("./video/VideoEditor")),
  audio: lazy(() => import("./audio/AudioEditor")),
  text: lazy(() => import("./text/TextEditor")),
  document: lazy(() => import("./document/DocumentEditor")),
  chat: lazy(() => import("./chat/ChatEditor")),
  pointcloud: lazy(() => import("./pointcloud/PointCloudEditor")),
  series: lazy(() => import("./series/SeriesEditor")),
  volume: lazy(() => import("./volume/VolumeEditor")),
};

const address = (workspace: Workspace, stage: Stage, queue: boolean, group?: string | null) =>
  `/tasks/${workspace.task.id}?stage=${stage}${queue ? "&queue" : ""}${inGroup(group)}`;

/** Opens what somebody finished, as they left it. From there it goes on to what was before it. */
export const finishedAt = ({ id, task_id, stage }: Schemas["FinishedTask"]): string =>
  `/tasks/${task_id}?stage=${stage}&finished=${id}`;

/** Why there is no task to show. There is no menu here, so it has the way back to the work. */
function NotOpened({ error, retry }: { error: unknown; retry: () => void }) {
  const isFinal = error instanceof ApiError && error.code === "project_archived";
  return (
    <LoadError
      error={error}
      retry={isFinal ? undefined : retry}
      leave={
        <ButtonLink to="/" variant="primary">
          To your work
        </ButtonLink>
      }
      className="pt-40"
    />
  );
}

const RETRY = 5_000;

/**
 * /projects/:projectId/label: takes the next task and goes there, or says that all is done.
 * Without a connection it waits for one.
 */
export function QueuePage() {
  const { projectId = "" } = useParams();
  const [params] = useSearchParams();
  const stage: Stage = params.get("stage") === "review" ? "review" : "annotate";
  const go = useNavigate();
  const { key } = useLocation(); // another one when somebody asks for work from this very page
  const [error, setError] = useState<unknown>(null);
  const [empty, setEmpty] = useState(false);
  const [away, setAway] = useState(false);
  const done = useDoneHere();
  const [adding, setAdding] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { data: project } = useProjectQuery(projectId);

  useEffect(() => leaveDone, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt and key ask again
  useEffect(() => {
    let here = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = () => setAttempt((n) => n + 1);
    setError(null);
    setEmpty(false);
    const waits = () => {
      if (here) setAdding(true);
      return here;
    };
    takeNext(projectId, stage, undefined, waits).then(
      (next) => {
        if (!here) return;
        setAway(false);
        if (!next) return setEmpty(true);
        carryDone(`/tasks/${next.task.id}`);
        go(address(next, stage, true), { replace: true });
      },
      (e) => {
        if (!here) return;
        if (!isAway(e)) return setError(e);
        setAway(true);
        timer = setTimeout(again, RETRY);
        window.addEventListener("online", again);
      },
    );
    return () => {
      here = false;
      clearTimeout(timer);
      window.removeEventListener("online", again);
    };
  }, [projectId, stage, go, attempt, key]);
  useTitle(project?.name);

  if (error) return <NotOpened error={error} retry={() => setAttempt((n) => n + 1)} />;
  if (empty) return <QueueEnd projectId={projectId} stage={stage} />;
  const note = away
    ? done
      ? "No connection. Your work is submitted as soon as it is back."
      : "No connection. The next task opens as soon as it is back."
    : adding && "Adding tasks. The first one opens by itself.";
  return (
    <Opening
      known={{ project: project?.name }}
      note={note || undefined}
      onLeave={() => leaveTo(go, `/projects/${projectId}`)}
    />
  );
}

/** /tasks/:taskId?take=annotate|review|again: takes the task, or takes it back, and opens it. */
export function EditorPage() {
  const [params] = useSearchParams();
  const take = params.get("take");
  return take ? <Taking take={take as Stage | "again"} /> : <OpenPage />;
}

function Taking({ take }: { take: Stage | "again" }) {
  const { taskId = "" } = useParams();
  const [params] = useSearchParams();
  const go = useNavigate();
  const asked = useRef(false);
  const isHere = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as it changes the task
  useEffect(() => {
    isHere.current = true;
    const leave = () => {
      isHere.current = false;
    };
    if (asked.current) return leave;
    asked.current = true;
    const path = { params: { path: { task_id: taskId } } };
    (take === "again"
      ? http.POST("/tasks/{task_id}/change", path)
      : http.POST("/tasks/{task_id}/claim", { ...path, body: { stage: take } })
    ).then(
      ({ data }) => {
        if (!isHere.current) return;
        handOver(data!);
        go(address(data!, data!.work!.stage, false, params.get("group")), { replace: true });
      },
      (error) => {
        if (!isHere.current) return;
        toastError(error);
        go(`/tasks/${taskId}`, { replace: true }); // to look at it at least
      },
    );
    return leave;
  }, []);
  return <Opening known={knownOf(taskId)} onLeave={() => leaveTo(go, "/")} />;
}

/**
 * /tasks/:taskId?stage=annotate|review[&queue][&group=DOUBT][&finished=MOMENT], where the moment is an id from
 * the list of what somebody finished,
 * or, to look at two sets of labels together, ?show=ASSIGNMENT&compare=ASSIGNMENT. compare can
 * also name a model, whose newest suggestions are shown on top, with &sure=0.4 only those it is at
 * least so sure of.
 */
function OpenPage() {
  const { taskId = "" } = useParams();
  const [params] = useSearchParams();
  const stage = (params.get("stage") as Stage | null) ?? undefined;
  const queue = params.has("queue");
  const finished = params.has("finished");
  const show = params.get("show");
  const compare = params.get("compare");
  const sure = Number(params.get("sure") ?? 0);
  const [opened, setOpened] = useState<{ workspace: Workspace; session: EditorSession } | null>(
    null,
  );
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const go = useNavigate();
  const undone = !!useLocation().state?.undone;
  useEffect(
    () => () => {
      void stopQueue();
      closeInstructions();
      leaveDone();
    },
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt loads the task again
  useEffect(() => {
    let current = true;
    let session: EditorSession | null = null;
    setError(null);
    openTask(taskId, stage).then(
      async (workspace) => {
        if (!current) return;
        const shown = workspace.work
          ? null
          : workspace.others.find((o) => o.assignment_id === show);
        const annotations = shown?.annotations ?? workspace.annotations;
        const others = workspace.others.map((o) =>
          o.origin && o.origin === compare
            ? { ...o, annotations: o.annotations.filter((a) => (a.confidence ?? 1) >= sure) }
            : o,
        );
        session = new EditorSession({ ...workspace, annotations, others }, shown?.assignment_id);
        session.goesOn = queue;
        const other = workspace.others.findLast(
          (o) => compare !== null && (o.assignment_id === compare || o.origin === compare),
        );
        if (other) session.compare(other.assignment_id);
        const restored = await session.restore();
        // Without them the labels can be reviewed all the same.
        const disputes = await disputesOf(workspace).catch(() => null);
        if (!current) return;
        const review = disputes && new Review(session, disputes);
        session.review = review;
        if (!restored && !areChosen(workspace) && isFreshReview(workspace)) {
          const answers = startOf(workspace);
          if (review) review.begin(answers);
          else session.startWith(answers);
        }
        if (!session.state.readOnly && session.stage === "review") {
          if (review) review.goOn();
          // What is asked about a chat stands beside it, all of it in sight.
          else if (workspace.item.modality !== "chat") session.lookThrough();
        }
        // Who took the task back expects their changes in it.
        if (restored && !undone) toast(`${plural(restored, "unsaved change")} brought back`);
        if (current) setOpened({ workspace, session });
      },
      (e) => current && setError(e),
    );
    return () => {
      current = false;
      session?.close().then((saved) => {
        if (!saved)
          toast(
            "Your last changes could not be saved yet. They are kept in this browser and sent later",
          );
      });
    };
  }, [taskId, stage, show, compare, sure, queue, attempt]);

  // The task before stays on the screen until this one is there, but nothing in it can be used.
  const isBefore = !!opened && opened.workspace.task.id !== taskId;
  const open = opened && (!isBefore || queue || finished) ? opened : null;
  useTitle(open?.workspace.item.key);
  if (error) return <NotOpened error={error} retry={() => setAttempt((n) => n + 1)} />;
  if (!open) {
    return <Opening known={knownOf(taskId)} onLeave={() => leaveTo(go, "/")} />;
  }
  return (
    // Somebody who takes the task gets a new editor, so its keys are added in the usual order again.
    <SessionProvider
      key={[open.workspace.task.id, attempt, open.workspace.work?.state].join()}
      session={open.session}
    >
      <div inert={isBefore} className="contents">
        <Finishing {...open} queue={queue} reopen={() => setAttempt((n) => n + 1)} />
      </div>
    </SessionProvider>
  );
}

/** Back to where somebody came from, or to the place this belongs to. */
function leaveTo(go: NavigateFunction, otherwise: string): void {
  if (window.history.state?.idx > 0) go(-1);
  else go(otherwise);
}

/** What is in the way of submitting. Labels whose class is gone come before anything else. */
function inWords(problems: LabelProblem[], { labels, workspace }: EditorState): string {
  const drawn = [...labels.values()].filter(hasClass);
  const old = outdated(workspace.label_schema, drawn).length;
  if (old === 1) return "1 label no longer fits. Choose another class for it, or delete it";
  if (old) return `${old} labels no longer fit. Choose another class for them, or delete them`;
  const open = drawn.filter(needsSpeaker).length;
  if (open) return `Say who speaks in ${plural(open, "segment")}`;
  const more =
    problems.length > 1 ? ` and ${plural(problems.length - 1, "more thing", "more things")}` : "";
  return `${problems[0]!.message}${more}`;
}

/** Going back, one by one, through what somebody finished in a project, and to where they were. */
function useWayBack({ project, task, work }: Workspace, stage: Stage, queue: boolean) {
  const go = useNavigate();
  const [params] = useSearchParams();
  const from: string | undefined = useLocation().state?.from;
  const finished = params.get("finished");
  const query = { project_id: project.id, stage, after: finished ?? undefined, limit: 1 };
  const { data } = api.useQuery(
    "get",
    "/me/finished",
    { params: { query } },
    { enabled: !!work && (queue || !!finished) },
  );
  if (!work || !(queue || finished)) return {};
  return {
    before: {
      exists: !!data?.items.length,
      open: async () => {
        // Asked again, because the last one may have been submitted a moment ago.
        const { data } = await http.GET("/me/finished", { params: { query } });
        const [last] = data!.items;
        if (!last) return;
        go(`${finishedAt(last)}${queue ? "&queue" : ""}`, {
          replace: true,
          state: { from: finished ? from : task.id },
        });
      },
    },
    goOn: finished
      ? () =>
          go(
            from
              ? `/tasks/${from}?stage=${stage}&queue`
              : `/projects/${project.id}/label?stage=${stage}`,
            { replace: true },
          )
      : undefined,
  };
}

interface How {
  /** It is sent later, because there was no connection. */
  waits?: boolean;
  /** The work of others was sent back to them. */
  isReturn?: boolean;
}

/** Takes away what was said when a task was left. It would lie over the task that opens next. */
let hideLeft = (): void => {};

/** What happens when a task is submitted, accepted, sent back, skipped or left. */
function Finishing({
  workspace,
  session,
  queue,
  reopen,
}: {
  workspace: Workspace;
  session: EditorSession;
  queue: boolean;
  reopen: () => void;
}) {
  const go = useNavigate();
  const [params] = useSearchParams();
  const { task, project, item, work } = workspace;
  const stage = work?.stage ?? "annotate";
  const { data: detail } = useProjectQuery(project.id);
  const wayBack = useWayBack(workspace, stage, queue);
  const finished = params.has("finished");
  const Editor = EDITORS[item.modality];
  useEffect(() => hideLeft(), []);

  useEffect(() => {
    if (!queue || !work || finished) return;
    const prepare = () => prepareNext(project.id, stage, task.id);
    const timer = setTimeout(prepare, 600);
    window.addEventListener("online", prepare); // it may have failed without a connection
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", prepare);
    };
  }, [queue, work, finished, project.id, stage, task.id]);

  const group = params.get("group");
  const leave = () =>
    leaveTo(
      go,
      group ? `/projects/${project.id}/tasks?doubt=${group}&settle=1` : `/projects/${project.id}`,
    );
  const takeBack = async () => {
    const { data } = await http.POST("/tasks/{task_id}/take-back", {
      params: { path: { task_id: task.id } },
      body: { stage },
    });
    return data!;
  };

  /** Opens this task again, in place of the one that came after it if there is one. */
  const undo = async ({ waits, isReturn }: How, replace = false) => {
    try {
      if (waits && (await recall(session))) handOver(session.asSaved);
      else {
        handOver(await takeBack());
        if (isReturn) await session.keepChanges();
      }
      go(address(workspace, stage, queue, group), { replace, state: { undone: true } });
    } catch (error) {
      toastError(error);
    }
  };

  /** The next one of the group that this one is from. */
  const nextInGroup = async (doubt: string) => {
    const { data } = await http.GET("/projects/{project_id}/doubts/tasks", {
      params: { path: { project_id: project.id }, query: { doubt, open: true, limit: 20 } },
    });
    const wanted = stage === "review" ? "review" : "todo";
    return data!.items.find((t) => t.task_id !== task.id && t.state === wanted)?.task_id;
  };

  const done = async (what: string, how: How = {}) => {
    void refresh(
      "/projects/{project_id}",
      "/projects/{project_id}/tasks/query",
      "/tasks/{task_id}",
      "/tasks/{task_id}/labels",
      "/tasks/{task_id}/history",
      "/me/work",
      "/me/tasks",
      "/me/finished",
    );
    if (how.waits) waiting.setState((tasks) => new Set(tasks).add(task.id), true);
    const away = () => {
      hideLeft = toast(how.waits ? `${what}, sent once you are online` : what, {
        label: "Undo",
        run: () => void undo(how),
      });
      leave();
    };
    // One task after the other is one step for the browser, so that one step back leaves.
    const goOn = (at: string, to: string) => {
      justDid({ taskId: task.id, text: what, undo: () => void undo(how, true), at });
      go(to, { replace: true });
    };
    if (group) {
      const next = await nextInGroup(group).catch(() => undefined);
      return next ? goOn(`/tasks/${next}`, workAt(next, stage, group)) : away();
    }
    if (!queue) return away();
    let next: Workspace | null = null;
    try {
      next = await takeNext(project.id, stage, task.id);
    } catch (error) {
      if (!isAway(error)) {
        toastError(error);
        return away();
      }
    }
    // Without a next one, the page of the queue says why, and waits for a connection.
    const at = next ? `/tasks/${next.task.id}` : `/projects/${project.id}/label`;
    goOn(at, next ? address(next, stage, true) : `${at}?stage=${stage}`);
  };

  const actions: EditorActions = {
    leave,
    permissions: detail?.permissions ?? [],
    submit: async () => {
      const { review } = session;
      const open = review?.undecided ?? [];
      if (open[0]) {
        review!.go(open[0].id);
        return say(session, `${open.length} left to decide`, { tone: "bad" });
      }
      const { problems, waits } = await session.submit(whoIsHere()).catch((error) => {
        if (session.state.save === "lost") return { problems: null, waits: false }; // it says why
        throw error;
      });
      if (!problems) return;
      if (problems.length) {
        const first = problems.find((p) => p.annotation_id)?.annotation_id;
        if (first) session.select([first]);
        say(session, inWords(problems, session.state), { tone: "bad" });
      } else await done(stage === "review" ? "Accepted" : "Submitted", { waits });
    },
    sendBack: async (comment, assignmentIds) => {
      await session.sendBack(comment, assignmentIds);
      const all = authorsIn(workspace.others);
      const asked = assignmentIds?.length
        ? all.filter((s) => assignmentIds.includes(s.assignment_id))
        : all;
      // What came from a file under a name only goes to whoever is free.
      const names = asked.flatMap((s) => (s.user?.has_account ? [firstName(s.user.name)] : []));
      await done(names.length ? `Sent back to ${listed(names)}` : "Sent back", { isReturn: true });
    },
    skip: async (reason) => {
      await session.skip(reason);
      await done("Skipped");
    },
    claim: async (wanted) => {
      const { data } = await http.POST("/tasks/{task_id}/claim", {
        params: { path: { task_id: task.id } },
        body: { stage: wanted },
      });
      handOver(data!);
      // Going to another address opens the task again by itself.
      if (params.get("stage") === wanted) reopen();
      else go(address(data!, wanted, false, group) + samePlace(), { replace: true });
    },
    takeBack: async () => {
      const opened =
        work && !workspace.final_because
          ? await takeBack()
          : (
              await http.POST("/tasks/{task_id}/change", {
                params: { path: { task_id: task.id } },
              })
            ).data!;
      const now = opened.work!.stage;
      handOver(opened);
      forgetDone();
      void refresh("/me/tasks", "/me/finished");
      // Going to another stage opens the task again by itself.
      const isHere = params.get("stage") === now;
      if (isHere) reopen();
      if (finished || !isHere)
        go(address(opened, now, queue, group) + samePlace(), { replace: true });
    },
    ...wayBack,
    reload: reopen,
  };

  return (
    <EditorActionsProvider value={actions}>
      <Suspense
        fallback={<Opening known={{ name: item.key, project: project.name }} onLeave={leave} />}
      >
        <Editor />
      </Suspense>
    </EditorActionsProvider>
  );
}
