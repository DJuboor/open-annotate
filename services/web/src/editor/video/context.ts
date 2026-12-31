/** What the page knows about a player, whether it plays a video or the scans of a drive. */
import { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import { useClasses, useSession } from "../context";
import { readPlace, writePlace } from "../place";
import { leftAt } from "../required";
import { framesOf } from "./acts";
import type { Playback, PlayerState } from "./player";

/** Part of what the player is doing: `usePlayer(player, (s) => s.playing)`. */
export const usePlayer = <T>(player: Playback, select: (state: PlayerState) => T): T =>
  useStore(player.store, select);

/** The frame in the address: a link leads to the same picture. */
export function useFrameOfAddress() {
  const taskId = useSession().state.workspace.task.id;
  return useMemo(() => {
    const address = {
      frame: readPlace("frame"),
      /** Writes down where a player is. Returns how to stop that. */
      follow(player: Playback): () => void {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = player.store.subscribe(({ calm, playing }, before) => {
          if (calm === before.calm && playing === before.playing) return;
          clearTimeout(timer);
          if (playing || calm < 0) return;
          timer = setTimeout(() => {
            address.frame = calm;
            writePlace(taskId, "frame", calm);
          }, 500);
        });
        return () => {
          stop();
          clearTimeout(timer);
        };
      },
    };
    return address;
  }, [taskId]);
}

/** Selecting something that is not in this frame, for example in the list, goes to where it is. */
export function useWhereSelected(player: Playback | null): void {
  const session = useSession();
  const classes = useClasses();
  useEffect(() => {
    if (!player) return;
    return session.store.subscribe(({ selected, labels, attempted }, before) => {
      const [id, more] = selected;
      if (selected === before.selected || !id || more || player.state.playing) return;
      const label = labels.get(id)!;
      const frames = framesOf(label, player);
      // After somebody tried to submit, to the frame in which something is still missing.
      const asked = attempted ? (classes.get(label.class_id)?.attributes ?? []) : [];
      const left = asked.map((a) => leftAt(a, label)).find((frame) => frame != null);
      if (left != null) player.goto(left);
      else if (frames && (player.at < frames[0] || player.at > frames[1])) player.goto(frames[0]);
    });
  }, [session, player, classes]);
}
