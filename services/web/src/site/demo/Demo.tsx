/** Opens the samples and the files of visitors, one task after the other. */
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { Schemas } from "@/api/client";
import { loadPicture } from "@/editor/canvas/picture";
import type { Segmenter } from "@/editor/canvas/tools/smart/segmenter";
import type { ModelFiles } from "@/editor/canvas/tools/smart/worker";
import { SessionProvider } from "@/editor/context";
import { EDITORS } from "@/editor/EditorPage";
import { type EditorActions, EditorActionsProvider } from "@/editor/Frame";
import type { MemoryServer } from "@/editor/memory";
import { say } from "@/editor/say";
import { EditorSession } from "@/editor/session";
import type { Label, Workspace } from "@/editor/types";
import { plural } from "@/lib/format";
import { Button } from "@/ui";
import { type FromDemo, KINDS, type KindId, type ToDemo } from "../kinds";
import { exported } from "./exports";
import { models } from "./models";
import known from "./outlines.json";
import { taskFor } from "./own";
import { DemoSegmenter } from "./segmenter";

type Project = Schemas["ProjectDetail"];
type Tell = (message: FromDemo) => void;

interface Open {
  kind: KindId;
  /** The tasks of this kind, and which one is open. At the end none is. */
  tasks: string[];
  at: number;
  /** The name of the visitor's file. */
  own: string | null;
}

const outlines = new Map<string, { rings: [number, number][][] }[]>();

const segmenter = new DemoSegmenter(
  async () => (await models()).find((m) => m.config.task === "segment") as unknown as ModelFiles,
  outlines,
);

const samples = new Map<KindId, Promise<string[]>>();

/** Gets a sample and puts its tasks on the server. */
function load(server: MemoryServer, kind: KindId): Promise<string[]> {
  const get = async () => {
    const { sample } = KINDS.find((k) => k.id === kind)!;
    const response = await fetch(`samples/${sample}.json`);
    if (!response.ok) throw new Error("This sample could not be loaded. Reload the page");
    const { project, tasks }: { project: Project; tasks: Workspace[] } = await response.json();
    return tasks.map((task) => {
      const shapes = (known as unknown as Record<string, [number, number][][][]>)[task.item.key];
      if (shapes)
        outlines.set(
          task.item.id,
          shapes.map((rings) => ({ rings })),
        );
      // The worker that follows things in a video reads the file itself, from another folder.
      const url = task.item.url && new URL(task.item.url, document.baseURI).href;
      // A project for each, so every photo starts with the class of what is on it.
      const id = task.task.id;
      server.add(
        { ...project, id },
        { ...task, item: { ...task.item, url }, project: { ...task.project, id } },
      );
      return id;
    });
  };
  const loading = samples.get(kind) ?? get();
  samples.set(kind, loading);
  loading.catch(() => samples.delete(kind));
  return loading;
}

export function Demo({
  server,
  tell,
  provide,
}: {
  server: MemoryServer;
  tell: Tell;
  provide: (segmenter: Segmenter) => void;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const wanted = useRef<KindId | null>(null);

  const show = useCallback(
    async (kind: KindId, at = 0) => {
      wanted.current = kind;
      try {
        const tasks = await load(server, kind);
        if (wanted.current === kind) setOpen({ kind, tasks, at, own: null });
      } catch (error) {
        tell({ problem: (error as Error).message });
      }
    },
    [server, tell],
  );

  const bring = useCallback(
    async (file: File) => {
      try {
        const [like] = await load(server, "outline");
        const start = server.tasks.get(like!)!.start;
        const { kind, workspace } = await taskFor(file, start);
        const project = server.projects.get(start.project.id)!;
        const { id, name } = workspace.project;
        server.add({ ...project, id, name, modality: workspace.item.modality }, workspace);
        wanted.current = kind;
        setOpen({ kind, tasks: [workspace.task.id], at: 0, own: file.name });
      } catch (error) {
        tell({ problem: (error as Error).message });
      }
    },
    [server, tell],
  );

  useEffect(() => {
    provide(segmenter);
    const stop = segmenter.model.subscribe(({ phase, progress, quick }) =>
      tell({ model: { phase, progress, quick } }),
    );
    const listen = ({ data, origin }: MessageEvent<ToDemo>) => {
      if (origin !== window.location.origin) return;
      if ("show" in data) void show(data.show);
      else if ("file" in data) void bring(data.file);
      else if ("near" in data) segmenter.start();
    };
    const over = (event: DragEvent) => event.preventDefault();
    const drop = (event: DragEvent) => {
      event.preventDefault();
      const file = event.dataTransfer?.files[0];
      if (file) void bring(file);
    };
    window.addEventListener("message", listen);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    tell({ ready: true });
    return () => {
      stop();
      window.removeEventListener("message", listen);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [show, bring, tell, provide]);

  if (!open) return null;
  const task = open.tasks[open.at];
  if (!task) {
    const again = () => {
      for (const id of open.tasks) server.tasks.get(id)?.reset();
      setOpen({ ...open, at: 0 });
    };
    return <Finished count={open.tasks.length} again={again} />;
  }
  const go = (by: number) => setOpen({ ...open, at: open.at + by });
  const { kind, own } = open;
  return <Editing key={task} {...{ server, task, tell, go, kind, own }} isFirst={!open.at} />;
}

function Finished({ count, again }: { count: number; again: () => void }) {
  return (
    <div className="grid h-dvh place-content-center justify-items-center gap-1 px-6 text-center">
      <h1 className="font-semibold text-heading">
        {count === 1 ? "Submitted" : `You labeled ${plural(count, "item")}`}
      </h1>
      <p className="max-w-96 text-ink-2">
        In your installation the next task would be here now, and a reviewer would see what you did.
      </p>
      <Button className="mt-4" onClick={again}>
        Start again
      </Button>
    </div>
  );
}

function Editing({
  server,
  task,
  kind,
  own,
  isFirst,
  tell,
  go,
}: {
  server: MemoryServer;
  task: string;
  kind: KindId;
  own: string | null;
  isFirst: boolean;
  tell: Tell;
  go: (by: number) => void;
}) {
  const [session, setSession] = useState<EditorSession | null>(null);
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt opens the task again
  useEffect(() => {
    const session = new EditorSession(server.tasks.get(task)!.workspace());
    setSession(session);
    return () => void session.close();
  }, [server, task, attempt]);

  // The page shows the photo itself until the editor has it too.
  useEffect(() => {
    if (!session) return;
    const { modality, url } = session.state.workspace.item;
    const photo = modality === "image" && url ? loadPicture(url).catch(() => null) : null;
    void Promise.resolve(photo).then(() => tell({ seen: true }));
  }, [session, tell]);

  // What the export would say, right after every change.
  useEffect(() => {
    if (!session) return;
    let before = new Set(session.state.labels.keys());
    let latest: string | null = null;
    const send = () => {
      const { workspace, labels, selected, activeClass } = session.state;
      const added = [...labels.keys()].find((id) => !before.has(id));
      before = new Set(labels.keys());
      latest = added ?? [...selected].at(-1) ?? (latest && labels.has(latest) ? latest : null);
      const rows = exported(kind, workspace, [...labels.values()]);
      const { hovered, clicked } = segmenter.pointed.getState();
      for (const [id, found] of Object.entries({ clicked, hovered })) {
        if (!found || !activeClass) continue;
        const { kind: shape, data } = found;
        const draft = { id, class_id: activeClass, kind: shape, data, attributes: {} } as Label;
        const row = exported(kind, workspace, [...labels.values(), draft]).at(-1);
        if (row) rows.push({ ...row, draft: true });
        latest = id;
      }
      tell({ kind, rows, latest, own, isFirst });
    };
    const nothing = { hovered: null, clicked: null };
    segmenter.pointed.setState(nothing);
    segmenter.clicks = false;
    send();
    const stops = [
      segmenter.pointed.subscribe(send),
      session.store.subscribe((now, then) => {
        if (now.labels !== then.labels) segmenter.pointed.setState(nothing);
        if (now.labels !== then.labels || now.selected !== then.selected) send();
      }),
    ];
    const click = ({ target }: PointerEvent) => {
      segmenter.clicks = !(target as Element).closest("button, aside");
    };
    const leave = () => segmenter.pointed.setState({ hovered: null });
    const key = ({ key, metaKey, ctrlKey }: KeyboardEvent) => {
      if (key === "Escape" || (key === "z" && (metaKey || ctrlKey)))
        segmenter.pointed.setState(nothing);
    };
    // The page around the editor can use a key that nothing in here had a use for.
    const unused = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) tell({ escape: true });
    };
    const page = document.documentElement;
    window.addEventListener("pointerup", click, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keydown", unused);
    page.addEventListener("pointerleave", leave);
    return () => {
      for (const stop of stops) stop();
      window.removeEventListener("pointerup", click, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keydown", unused);
      page.removeEventListener("pointerleave", leave);
    };
  }, [session, kind, own, isFirst, tell]);

  // Pointing is the quickest way to an outline, so the demo starts with that tool.
  useEffect(() => {
    if (!session || kind !== "outline") return;
    const timer = setInterval(() => {
      const button = document.querySelector<HTMLElement>('[aria-label^="Smart select"]');
      if (!button) return;
      clearInterval(timer);
      button.click();
    }, 50);
    return () => clearInterval(timer);
  }, [session, kind]);

  if (!session) return null;
  const reopen = () => setAttempt((n) => n + 1);
  const actions: EditorActions = {
    permissions: ["task.annotate"],
    leave: null,
    submit: async () => {
      const { problems } = await session.submit();
      if (!problems.length) return go(1);
      const more = problems.length > 1 ? ` and ${problems.length - 1} more` : "";
      say(session, `${problems[0]!.message}${more}`, { tone: "bad" });
    },
    skip: async (reason) => {
      await session.skip(reason);
      go(1);
    },
    sendBack: async () => {},
    claim: async () => {},
    takeBack: async () => {},
    reload: reopen,
  };
  const Editor = EDITORS[session.state.workspace.item.modality];
  return (
    <SessionProvider key={attempt} session={session}>
      <EditorActionsProvider value={actions}>
        <div data-kind={kind} className="contents">
          <Suspense>
            <Editor />
          </Suspense>
        </div>
      </EditorActionsProvider>
    </SessionProvider>
  );
}
