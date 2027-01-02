/** After a box was moved in a track that has a keyframe in almost every frame. */
import { useEffect } from "react";
import { useStore } from "zustand";
import { Button, Tooltip } from "@/ui";
import { useEditor, useSession } from "../context";
import { ACTS, here } from "./acts";
import { usePlayer } from "./context";
import { correctionsOf, watchCorrections } from "./corrections";
import type { Playback } from "./player";

const act = ACTS.find((a) => a.keys === "z")!;

/** The button that moves the frames around this one too, or null when nothing was moved here. */
export function useStretch(player: Playback) {
  const session = useSession();
  useEffect(() => watchCorrections(session, player), [session, player]);
  const last = useStore(correctionsOf(session).offer, (s) => s.last);
  const readOnly = useEditor((s) => s.readOnly);
  useEditor((s) => s.selected);
  usePlayer(player, (s) => s.calm);
  const at = here(session, player);
  if (!last || readOnly || !act.can(at)) return null;
  return (
    <Tooltip content="The frames up to the next keyframes move along" keys="z">
      <Button size="sm" onClick={() => act.run(at)}>
        Move around it too
      </Button>
    </Tooltip>
  );
}

/** Over the picture, where no bar is below it. */
export function StretchBar({ player }: { player: Playback }) {
  const button = useStretch(player);
  if (!button) return null;
  return (
    <div className="-translate-x-1/2 absolute bottom-4 left-1/2 z-10 flex w-max max-w-[94%] animate-fade items-center gap-3 rounded-lg bg-raised py-1.5 pr-1.5 pl-4 shadow-pop">
      <span className="text-ink-2">Moved here</span>
      {button}
    </div>
  );
}
