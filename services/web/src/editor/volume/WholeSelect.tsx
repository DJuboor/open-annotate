/** Smart select in a stack of slices: with a model for all of them at once, or else slice by slice. */
import { X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useStore } from "zustand";
import { useCan } from "@/shell/me";
import { Button, IconButton, Spinner, Waiting } from "@/ui";
import type { Board } from "../canvas/board";
import { useBoardState } from "../canvas/Canvas";
import { useEditor } from "../context";
import { Message, useConnected } from "../image/SmartSelect";
import type { ScanPlayer } from "../pointcloud/playing";
import { OpenScan } from "./openScan";
import type { Viewer } from "./viewer";
import { WholeTool } from "./wholeTool";

export function WholeSelect({
  board,
  viewer,
  player,
  children,
}: {
  board: Board;
  viewer: Viewer;
  player: ScanPlayer<true> | null;
  /** Smart select for one slice, where no model is connected that sees all of them. */
  children: ReactNode;
}) {
  const task = useEditor((s) => s.workspace.task.id);
  const readOnly = useEditor((s) => s.readOnly);
  const models = useConnected();
  const model = models.data?.find((m) =>
    m.capabilities.some((c) => c.sessions && c.modalities.includes("volume")),
  )?.id;
  const [tool, setTool] = useState<WholeTool | null>(null);
  useEffect(() => {
    if (!model || readOnly) return;
    const scan = new OpenScan(task, model);
    const made = new WholeTool(board, scan, () => Math.max(0, player?.at ?? 0));
    board.addTool("smart", made);
    viewer.onPoint = (place, isOutside) => {
      if (board.tool === made) made.point(place, isOutside);
    };
    setTool(made);
    return () => {
      viewer.onPoint = null;
      scan.close();
    };
  }, [board, viewer, player, task, model, readOnly]);
  if (readOnly || models.isLoading) return null;
  if (model) return tool && <Status board={board} tool={tool} />;
  return (
    <>
      {children}
      <OneByOne board={board} />
    </>
  );
}

const PLACE = "-translate-x-1/2 absolute bottom-3 left-1/2 z-10";

/** Gets the model ready while the tool is chosen, and says what it does. */
function Status({ board, tool: { scan } }: { board: Board; tool: WholeTool }) {
  const isActive = useBoardState(board, (s) => s.tool) === "smart";
  const { phase, error, asking } = useStore(scan.store);
  useEffect(() => {
    if (isActive) scan.start();
  }, [isActive, scan]);
  if (!isActive) return null;
  if (phase === "failed")
    return (
      <Message className={PLACE}>
        {error}
        <Button size="xs" onClick={() => scan.start()}>
          Try again
        </Button>
      </Message>
    );
  if (phase !== "opening" && !asking) return null;
  return (
    <Waiting key={phase} after={300}>
      <Message className="absolute top-3 left-3 z-10">
        <Spinner className="size-3.5 text-ink-3" />
        {phase === "opening" ? "The model looks at the scan. You can click already" : "Outlining"}
      </Message>
    </Waiting>
  );
}

const SEEN = "oa-outlines-in-3d";

/** What would make it work on all slices. Once is enough. */
function OneByOne({ board }: { board: Board }) {
  const isActive = useBoardState(board, (s) => s.tool) === "smart";
  const mayConnect = useCan("integrations.manage");
  const [isSeen, setSeen] = useState(() => localStorage.getItem(SEEN) !== null);
  if (!isActive || isSeen) return null;
  return (
    <Message className={PLACE}>
      <span>
        This outlines one slice at a time.{" "}
        {mayConnect
          ? "Connect a model for outlines in 3D, such as nnInteractive, and a click outlines all slices"
          : "With a model for outlines in 3D a click outlines all slices. An owner of your organization can connect one"}
      </span>
      <IconButton
        icon={X}
        size="sm"
        label="Do not say this again"
        onClick={() => {
          localStorage.setItem(SEEN, "1");
          setSeen(true);
        }}
      />
    </Message>
  );
}
