/** Smart select in a stack of slices: with a model for all of them at once, or else slice by slice. */
import { type ReactNode, useEffect, useState } from "react";
import { useStore } from "zustand";
import { Button, Spinner, Waiting } from "@/ui";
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
  return children;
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
        {phase === "opening" ? "Preparing the scan" : "Outlining"}
      </Message>
    </Waiting>
  );
}
