/** Smart select in the image editor: gets the model, and says what it is doing. */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { api } from "@/api/client";
import { percent } from "@/lib/format";
import { useProjectQuery } from "@/shell/project";
import { Button, Meter, Spinner, Waiting } from "@/ui";
import type { Board, BoardState } from "../canvas/board";
import { useBoardState } from "../canvas/Canvas";
import { loadPicture, type Picture } from "../canvas/picture";
import { SmartTool } from "../canvas/tools/smart";
import {
  BrowserSegmenter,
  type Segmenter,
  ServerSegmenter,
  type Subject,
} from "../canvas/tools/smart/segmenter";
import type { ModelFiles } from "../canvas/tools/smart/worker";
import { useEditor, useSession } from "../context";
import { useEditorActions } from "../Frame";
import { upcoming } from "../queue";
import type { Workspace } from "../types";

/** One for all tasks, so the next one does not load the model again. */
let inBrowser: Segmenter | null = null;

/** Takes another one instead of loading the model that the server offers. */
export function provideSegmenter(segmenter: Segmenter): void {
  inBrowser = segmenter;
}

/** The models that the open task can be shown to. */
export function useConnected(isNeeded = true) {
  const { permissions, trial } = useEditorActions();
  const readOnly = useEditor((s) => s.readOnly);
  const project = useEditor((s) => s.workspace.project);
  const { data: detail } = useProjectQuery(trial ? undefined : project.id);
  const mayAsk = !readOnly && permissions.includes("task.annotate");
  return api.useQuery(
    "get",
    "/orgs/{org_id}/models",
    { params: { path: { org_id: detail?.org_id ?? "" } } },
    { enabled: isNeeded && mayAsk && !!detail, staleTime: 6e4 },
  );
}

/** The model that finds things: the one in the browser, or else an interactive one on the server. */
export function useSegmenter(): Segmenter | null {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const task = useEditor((s) => s.workspace.task);
  const { data: models, isFetched } = api.useQuery(
    "get",
    "/browser-models",
    {},
    { staleTime: 6e5 },
  );
  const model = models?.find((m) => m.config.task === "segment");
  const modality = useEditor((s) => s.workspace.item.modality);
  const { data: connected } = useConnected(isFetched && !model);
  const onServer = connected?.find((m) =>
    m.capabilities.some(
      (c) => c.task === "segment" && c.interactive && c.modalities.includes(modality),
    ),
  )?.id;
  const [segmenter, setSegmenter] = useState<Segmenter | null>(null);
  useEffect(() => {
    if (readOnly) return;
    if (model) {
      inBrowser ??= new BrowserSegmenter(model as unknown as ModelFiles);
      setSegmenter(inBrowser);
    } else if (onServer)
      setSegmenter(new ServerSegmenter(task.id, onServer, () => session.state.activeClass));
  }, [model, onServer, readOnly, task.id, session]);
  return readOnly ? null : segmenter;
}

export const subjectOf = (item: Workspace["item"], { image }: Picture): Subject => ({
  key: item.id,
  source: image,
  width: item.width || image.naturalWidth,
  height: item.height || image.naturalHeight,
});

/** Adds the tool once there is a model for it. */
export function useSmartSelect(
  board: Board | null,
  subject: Subject | null,
  /** Whether scripts may read its pixels. */
  readable: boolean,
  segmenter: Segmenter | null,
) {
  const tool = useSmartTool(board, segmenter);
  const usable = readable || segmenter instanceof ServerSegmenter;
  useEffect(() => {
    if (tool) tool.subject = usable ? subject : null;
  }, [tool, subject, usable]);
  if (!board || !tool || !subject) return null;
  return <SmartStatus board={board} tool={tool} subject={subject} blocked={!usable} />;
}

/**
 * The same for a slice of a scan, in the grays that are on the screen. A model on the server does
 * not know which ones those are, so this needs the one in the browser.
 *
 * @param subjectOf Paints the slice. It is asked once the slice has been on the screen for a moment.
 */
export function useSmartSlice(board: Board | null, key: string, subjectOf: () => Subject | null) {
  const segmenter = useSegmenter();
  const tool = useSmartTool(board, segmenter instanceof ServerSegmenter ? null : segmenter);
  const active = useStore(board?.store ?? NONE, (s) => s?.tool) === "smart";
  const [subject, setSubject] = useState<Subject | null>(null);
  const paint = useRef(subjectOf);
  paint.current = subjectOf;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another slice is painted again
  useEffect(() => {
    if (!tool) return;
    tool.subject = null;
    setSubject(null);
    if (!active) return;
    const timer = setTimeout(() => {
      tool.subject = paint.current();
      setSubject(tool.subject);
    }, 120);
    return () => clearTimeout(timer);
  }, [tool, active, key]);
  if (!board || !tool || !active) return null;
  return <SmartStatus board={board} tool={tool} subject={subject} blocked={false} />;
}
const NONE = createStore<BoardState | null>()(() => null);

function useSmartTool(board: Board | null, segmenter: Segmenter | null): SmartTool | null {
  const [tool, setTool] = useState<SmartTool | null>(null);
  useEffect(() => {
    if (!board || !segmenter) return;
    const tool = new SmartTool(board, segmenter);
    board.addTool("smart", tool);
    setTool(tool);
    return segmenter.store.subscribe((now, before) => {
      if (now.phase !== before.phase) board.tell();
      if (now.quick && !before.quick) tool.refresh();
    });
  }, [board, segmenter]);
  return tool;
}

/** Gets the model ready while the tool is chosen, and says how far it is. */
function SmartStatus({
  board,
  tool,
  subject,
  blocked,
}: {
  board: Board;
  tool: SmartTool;
  subject: Subject | null;
  blocked: boolean;
}) {
  const { segmenter } = tool;
  const active = useBoardState(board, (s) => s.tool) === "smart";
  const { phase, progress, error, reading } = useStore(segmenter.store);
  const next = useStore(upcoming);

  useEffect(() => {
    if (!active || blocked || phase === "failed" || !subject) return;
    void segmenter.prepare(subject).catch(() => {});
  }, [active, blocked, phase, segmenter, subject]);

  // The next picture gets ready while nothing else is going on.
  useEffect(() => {
    const url = next?.item.url;
    const isSmall = next?.item.modality === "image" && !next.item.levels_url;
    if (!active || phase !== "ready" || !url || !isSmall) return;
    const timer = setTimeout(async () => {
      const picture = await loadPicture(url).catch(() => null);
      if (picture?.readable) await segmenter.prepare(subjectOf(next.item, picture)).catch(() => {});
    }, 1200);
    return () => clearTimeout(timer);
  }, [active, phase, next, segmenter]);

  if (!active) return null;
  const place = "-translate-x-1/2 absolute bottom-3 left-1/2 z-10";
  if (blocked)
    return (
      <Message className={place}>
        Smart select cannot read this picture. The storage it is in has to allow this address in its
        CORS settings
      </Message>
    );
  if (phase === "failed")
    return (
      <Message className={place}>
        {error}
        <Button size="xs" onClick={() => segmenter.start()}>
          Try again
        </Button>
      </Message>
    );
  if (phase !== "ready")
    return (
      <Message className={place}>
        <span className="num whitespace-nowrap">
          {progress < 1 ? `Getting the model, ${percent(progress)}` : "Starting the model"}
        </span>
        <Meter value={progress} className="w-24" />
      </Message>
    );
  if (!reading) return null;
  return (
    <Waiting after={250}>
      <Message className="absolute top-3 left-3">
        <Spinner className="size-3.5 text-ink-3" />
        Looking at the picture
      </Message>
    </Waiting>
  );
}

export const Message = ({ className, children }: { className: string; children: ReactNode }) => (
  <div
    role="status"
    className={`${className} flex max-w-[90%] items-center gap-3 rounded-sm border bg-raised py-1.5 pr-1.5 pl-3 text-small shadow-pop [&:not(:has(button))]:pr-3`}
  >
    {children}
  </div>
);
