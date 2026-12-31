/** Marking a moment with a finger: where it starts, and where it ends. With keys, that is I and O. */
import { X } from "lucide-react";
import { Button, IconButton, Swatch } from "@/ui";
import { useClasses, useSession } from "../context";
import { endMoment, markFrame, momentClass, startMoment } from "./acts";
import { usePlayer } from "./context";
import type { Player } from "./player";

export function MomentBar({ player }: { player: Player }) {
  const session = useSession();
  const moment = usePlayer(player, (s) => s.moment);
  const classes = useClasses();
  const owner = moment ? classes.get(moment.class_id) : momentClass(session);
  if (!owner) return null;
  return (
    <>
      {moment && (
        <IconButton
          icon={X}
          label="Cancel"
          size="md"
          onClick={() => player.set({ moment: null })}
        />
      )}
      <span className="flex min-w-0 flex-1 items-center gap-2 px-2 font-[560]">
        <Swatch color={owner.color} />
        <span className="truncate">{owner.name}</span>
        {moment && <span className="num text-caption text-ink-3">from {moment.frame}</span>}
      </span>
      {!moment && (
        <Button size="sm" variant="ghost" onClick={() => markFrame(session, player)}>
          This frame
        </Button>
      )}
      <Button
        size="sm"
        onClick={() => (moment ? endMoment(session, player) : startMoment(session, player))}
      >
        {moment ? "Ends here" : "Starts here"}
      </Button>
    </>
  );
}
