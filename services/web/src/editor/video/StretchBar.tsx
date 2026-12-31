/** After a box was moved in a track that has a keyframe in almost every frame. */
import { useEffect } from "react";
import { useStore } from "zustand";
import { Button, Kbd } from "@/ui";
import { useEditor, useSession } from "../context";
import { ACTS, here } from "./acts";
import { usePlayer } from "./context";
import { correctionsOf, watchCorrections } from "./corrections";
import type { Playback } from "./player";

const act = ACTS.find((a) => a.keys === "z")!;

export function StretchBar({ player }: { player: Playback }) {
  const session = useSession();
  useEffect(() => watchCorrections(session, player), [session, player]);
  const last = useStore(correctionsOf(session).offer, (s) => s.last);
  const readOnly = useEditor((s) => s.readOnly);
  useEditor((s) => s.selected);
  usePlayer(player, (s) => s.calm);
  const at = here(session, player);
  if (!last || readOnly || !act.can(at)) return null;
  return (
    <div className="-translate-x-1/2 absolute bottom-4 md:bottom-14 left-1/2 z-10 md:pointer-coarse:bottom-20 flex w-max max-w-[94%] animate-fade items-center gap-3 rounded-lg bg-raised py-1.5 pr-1.5 pl-4 shadow-pop">
      <span className="text-ink-2">Moved in this frame</span>
      <Button size="sm" onClick={() => act.run(at)}>
        Move the frames around it too
        <span className="pointer-coarse:hidden">
          <Kbd keys="z" />
        </span>
      </Button>
    </div>
  );
}
