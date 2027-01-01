/** What people see of the following: the switch for it, and how far it is. */
import { X } from "lucide-react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Meter, Switch, Tooltip } from "@/ui";
import type { EngineState } from "./engine";
import type { Follower } from "./follower";

const KEY = "shift+t";
const LABEL = "Follow what I draw";
const NO_ENGINE = createStore<EngineState | null>()(() => null);

/** The key for the switch, which is there on a phone with a keyboard too. */
export function FollowKey({ follower }: { follower: Follower }) {
  const turn = () => follower.turn(!follower.store.getState().isOn);
  useShortcuts([{ keys: KEY, label: LABEL, group: "Tracks", run: turn }], !!follower.engine);
  return null;
}

/** Whether objects are followed as soon as they are drawn. */
export function FollowSwitch({ follower }: { follower: Follower }) {
  const isOn = useStore(follower.store, (s) => s.isOn);
  if (!follower.engine) return null;
  return (
    <Tooltip content="What you draw stays on its object in the frames that come" keys={KEY}>
      <span className="mr-2 flex items-center gap-2">
        <span aria-hidden className="@max-[60rem]:hidden whitespace-nowrap text-ink-2 text-small">
          {LABEL}
        </span>
        <span aria-hidden className="@min-[60rem]:hidden @max-[31rem]:hidden text-ink-2 text-small">
          Follow
        </span>
        <Switch aria-label={LABEL} checked={isOn} onChange={(on) => follower.turn(on)} />
      </span>
    </Tooltip>
  );
}

/**
 * How many objects are followed right now, and nothing when there are none.
 *
 * @param floats It lies on the picture, where the bar of the timeline has no room for it.
 */
export function Following({ follower, floats }: { follower: Follower; floats: boolean }) {
  const { objects, share, isBroken, isSubmitting } = useStore(follower.store);
  const engine = useStore(follower.engine?.store ?? NO_ENGINE);
  if (!objects) return null;
  const isLoading = engine?.phase === "loading";
  const many = plural(objects, "object");
  const text = isBroken
    ? (engine?.error ?? "This video cannot be read any more")
    : isLoading
      ? "Getting ready to follow"
      : isSubmitting
        ? "Submits when this is done"
        : `Following ${many}`;
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2",
        floats
          ? "-translate-x-1/2 absolute top-3 left-1/2 z-10 max-w-[94%] rounded-lg bg-raised py-1 pr-1 pl-3.5 shadow-pop"
          : "mr-3",
      )}
    >
      <span
        role="status"
        title={text}
        className={cn("num truncate text-small", isBroken ? "text-bad" : "text-ink-2")}
      >
        {text}
      </span>
      {isBroken ? (
        <Button size="xs" onClick={follower.retry}>
          Try again
        </Button>
      ) : (
        !isSubmitting && <Meter value={isLoading ? engine.progress : share} className="shrink-0" />
      )}
      {isSubmitting ? (
        <Tooltip content="Stops following, and submits what is there">
          <Button size="xs" onClick={follower.stop}>
            Submit now
          </Button>
        </Tooltip>
      ) : (
        <IconButton
          icon={X}
          label="Stop, and keep what was followed so far"
          side="top"
          size={floats ? "sm" : "xs"}
          onClick={follower.stop}
        />
      )}
    </div>
  );
}
