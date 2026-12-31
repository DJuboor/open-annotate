/** Where people were in very large pictures, so that a task that is opened again goes on there. */
import { useEffect } from "react";
import type { Stage } from "../canvas/stage";

const KEY = "oa.places";
const MOST = 100; // tasks, the last ones
const STILL = 300; // ms

/** A task, the scale, and the point of the picture that is in the middle. */
type Place = [taskId: string, scale: number, x: number, y: number];

const places = (): Place[] => JSON.parse(localStorage.getItem(KEY) ?? "[]") as Place[];

/** Shows a picture where this browser left it, and remembers each place where it comes to rest. */
export function usePlace(stage: Stage, taskId: string): void {
  useEffect(() => {
    const kept = places().find(([id]) => id === taskId);
    // Whoever follows a link to a label is there already.
    if (kept && stage.fitted) {
      const [, scale, x, y] = kept;
      const { clientWidth, clientHeight } = stage.host;
      stage.moveTo({ scale, x: clientWidth / 2 - x * scale, y: clientHeight / 2 - y * scale });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const keep = () => {
      timer = undefined;
      const others = places().filter(([id]) => id !== taskId);
      const { scale, x, y } = stage.view;
      const { clientWidth, clientHeight } = stage.host;
      const at = [(clientWidth / 2 - x) / scale, (clientHeight / 2 - y) / scale] as const;
      const here: Place[] = stage.fitted ? [] : [[taskId, scale, ...at]];
      localStorage.setItem(KEY, JSON.stringify([...here, ...others].slice(0, MOST)));
    };
    const stop = stage.onView(() => {
      clearTimeout(timer);
      timer = setTimeout(keep, STILL);
    });
    return () => {
      stop();
      if (timer === undefined) return;
      clearTimeout(timer);
      if (stage.host.clientWidth) keep();
    };
  }, [stage, taskId]);
}
