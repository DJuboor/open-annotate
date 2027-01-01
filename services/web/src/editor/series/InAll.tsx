/** Looks in all recordings of the project for what looks like the selected label. */
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { api, queries } from "@/api/client";
import { toastError } from "@/ui";
import { useEditorActions } from "../actions";
import { useEditor } from "../context";
import type { Plot } from "./plot";
import { usePlot, usePlotState } from "./usePlot";

/** Names of the channels that say what a label looks like: its own, or all that are shown. */
const compared = (plot: Plot, own: string[] | null | undefined): string[] =>
  own ?? plot.state.lanes.flatMap((l) => l.channels.map((i) => plot.copy!.channels[i]!.name));

/** null for people who do not manage the project, and where a label schema is only tried. */
export function useInAll() {
  const plot = usePlot();
  const go = useNavigate();
  const { permissions, trial } = useEditorActions();
  const { project, item } = useEditor((s) => s.workspace);
  const one = useEditor((s) => s.selected.size === 1);
  const params = { path: { project_id: project.id } };
  const find = api.useMutation("post", "/projects/{project_id}/rest", {
    onSuccess: async () => {
      queries.removeQueries({
        predicate: ({ queryKey }) => String(queryKey[1]).startsWith("/projects/{project_id}/rest"),
      });
      await go(`/projects/${project.id}/models/rest`);
    },
    onError: toastError,
  });
  if (!permissions.includes("project.manage") || trial) return null;
  return {
    isReady: one,
    isPending: find.isPending,
    run: () => {
      const [segment] = plot.selected;
      if (!segment || plot.selected.length > 1 || find.isPending) return;
      const { start_ms, end_ms, channels } = segment.label.data;
      const about = channels ?? null;
      const body = {
        item_id: item.id,
        class_id: segment.label.class_id,
        start_ms,
        end_ms,
        channels: compared(plot, about),
        about,
      };
      find.mutate({ params, body });
    },
  };
}

/** Goes to the time that the address names once the recording is open, as in /tasks/1?at=2500. */
export function useAskedTime(): void {
  const plot = usePlot();
  const copy = usePlotState((s) => s.copy);
  const [params] = useSearchParams();
  const [at] = useState(() => Number.parseFloat(params.get("at") ?? ""));
  useEffect(() => {
    if (copy && Number.isFinite(at)) plot.seek(at);
  }, [plot, copy, at]);
}
