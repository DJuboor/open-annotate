/** A recording over time to look around in, with labels on it. */
import { useEffect, useMemo } from "react";
import { SessionProvider } from "@/editor/context";
import { Stage } from "@/editor/series/Stage";
import { PlotContext, useNewPlot, usePlotState } from "@/editor/series/usePlot";
import { EditorSession } from "@/editor/session";
import type { Workspace } from "@/editor/types";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { Notice } from "@/ui";
import type { Drawn } from "./Picture";
import type { Shown } from "./Preview";

export default function Series({
  item,
  drawn,
  small,
}: {
  item: Shown;
  drawn?: Drawn;
  small?: boolean;
}) {
  const session = useMemo(() => new EditorSession(workspaceOf(item, drawn)), [item, drawn]);
  useEffect(() => () => void session.close(), [session]);
  return (
    <SessionProvider session={session}>
      <Look small={small} />
    </SessionProvider>
  );
}

function Look({ small }: { small?: boolean }) {
  const plot = useNewPlot();
  const isWide = useMedia("(min-width: 768px)");
  return (
    <div
      data-stage="turns"
      className={cn(
        "absolute inset-0 flex flex-col bg-surface",
        small && "pointer-events-none", // so that a page with several of them scrolls
      )}
    >
      {plot && (
        <PlotContext value={plot}>
          <Whole small={small || !isWide} />
        </PlotContext>
      )}
    </div>
  );
}

function Whole({ small }: { small: boolean }) {
  const isFailed = usePlotState((s) => s.failed);
  return (
    <>
      {isFailed && (
        <Notice tone="bad" className="m-6">
          This recording could not be loaded.
        </Notice>
      )}
      <Stage small={small} isFailed={isFailed} />
    </>
  );
}

/** What the editor needs to know of a task, for an item of which nothing can be changed. */
const workspaceOf = (item: Shown, drawn?: Drawn): Workspace => ({
  task: { id: "look", state: "done", round: 0, batch_name: null, due_at: null },
  project: { id: "look", name: "", instructions: "", workflow: {} },
  item: item as Workspace["item"],
  response_order: [],
  former_parts: [],
  label_schema: drawn?.schema ?? {},
  work: null,
  annotations: drawn?.labels ?? [],
  others: [],
  shown: null,
  returned_because: null,
  comments: [],
});
