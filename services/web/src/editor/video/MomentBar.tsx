/** Marking a moment: where it starts, and where it ends. In the bar, or with a thumb. */
import { X } from "lucide-react";
import { Button, IconButton, Kbd, Swatch, Tooltip } from "@/ui";
import { useClasses, useSession } from "../context";
import { useSmall } from "../Frame";
import { endMoment, markFrame, momentClass, startMoment } from "./acts";
import { usePlayer } from "./context";
import type { Player } from "./player";

export function MomentBar({ player }: { player: Player }) {
  const session = useSession();
  const moment = usePlayer(player, (s) => s.moment);
  const classes = useClasses();
  const small = useSmall();
  const owner = moment ? classes.get(moment.class_id) : momentClass(session);
  if (!owner) return null;
  return (
    <>
      <span className="mr-2 flex min-w-0 flex-1 items-center gap-2 font-[560] max-md:px-2">
        <Swatch color={owner.color} />
        <span className="truncate">{owner.name}</span>
        {moment && <span className="num text-caption text-ink-3">from {moment.frame}</span>}
      </span>
      {moment ? (
        <IconButton
          icon={X}
          label="Cancel"
          keys="escape"
          size={small ? "md" : "sm"}
          className="max-md:order-first"
          onClick={() => player.set({ moment: null })}
        />
      ) : (
        <Tooltip content="Mark only this frame, such as a cut" keys="shift+x">
          <Button size="sm" variant="ghost" onClick={() => markFrame(session, player)}>
            This frame
          </Button>
        </Tooltip>
      )}
      <Button
        size="sm"
        variant={moment ? "primary" : "secondary"}
        onClick={() => (moment ? endMoment(session, player) : startMoment(session, player))}
      >
        {moment ? "Ends here" : "Starts here"}
        <Kbd keys={moment ? "o" : "i"} inverted={!!moment} className="pointer-coarse:hidden" />
      </Button>
    </>
  );
}
