/** A picture larger than a browser can hold, as the image editor shows it. */
import { useEffect, useState } from "react";
import { http } from "@/api/client";
import type { Board } from "../canvas/board";
import { visiblePart } from "../canvas/draw";
import { clamp } from "../canvas/geometry";
import { Levels } from "../canvas/levels";
import type { Subject } from "../canvas/tools/smart/segmenter";
import { useEditor, useSession } from "../context";

/**
 * Loads the squares of a very large picture as they come into view.
 *
 * @returns undefined while its first bytes load, and null when they cannot be loaded or when the
 * picture is not that large.
 */
export function useLevels(board: Board | null): Levels | null | undefined {
  const session = useSession();
  const url = useEditor((s) => s.workspace.item.levels_url);
  const [levels, setLevels] = useState<Levels | null>();
  useEffect(() => {
    if (!board || !url) return;
    const stop = new AbortController();
    let opened: Levels | null = null;
    Levels.open(url, stop.signal).then(
      (made) => {
        if (stop.signal.aborted) return made.close();
        opened = made;
        made.onLoad = () => board.stage.redraw("picture");
        made.renew = async () => {
          const { data } = await http.GET("/tasks/{task_id}", {
            params: {
              path: { task_id: session.state.workspace.task.id },
              query: { stage: session.stage },
            },
          });
          return data?.item.levels_url ?? null;
        };
        setLevels(made);
      },
      () => stop.signal.aborted || setLevels(null),
    );
    return () => {
      stop.abort();
      setLevels(undefined);
      opened?.close();
    };
  }, [board, url, session]);
  return url ? levels : null;
}

/** What models get to see of it: parts, as sharp as they are. */
export const subjectIn = (key: string, levels: Levels, { stage }: Board): Subject => ({
  key,
  width: levels.width,
  height: levels.height,
  source: async (region, side) => (await levels.cut(region, side)).transferToImageBitmap(),
  seen: () => {
    const { clientWidth, clientHeight } = stage.host;
    const { x0, y0, x1, y1 } = visiblePart(stage.view, clientWidth, clientHeight);
    const across = (at: number) => Math.round(clamp(at, 0, levels.width));
    const down = (at: number) => Math.round(clamp(at, 0, levels.height));
    return { x0: across(x0), y0: down(y0), x1: across(x1), y1: down(y1) };
  },
});
