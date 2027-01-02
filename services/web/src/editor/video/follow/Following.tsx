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
      <span className="flex items-center gap-2 font-[560]">
        <span aria-hidden>Follow</span>
        <Switch aria-label={LABEL} checked={isOn} onChange={(on) => follower.turn(on)} />
      </span>
    </Tooltip>
  );
}

/** How many objects are followed right now and how far that is, and nothing when there are none. */
export function Following({ follower }: { follower: Follower }) {
  const { objects, share, isBroken, isSubmitting } = useStore(follower.store);
  const engine = useStore(follower.engine?.store ?? NO_ENGINE);
  if (!objects) return null;
  const isLoading = engine?.phase === "loading";
  const text = isBroken
    ? (engine?.error ?? "This video cannot be read any more")
    : isLoading
      ? "Getting ready to follow"
      : isSubmitting
        ? "Submits when this is done"
        : `Following ${plural(objects, "object")}`;
  return (
    <>
      <span
        role="status"
        title={text}
        className={cn("num mr-1 min-w-0 truncate", isBroken ? "text-bad" : "text-ink-2")}
      >
        {text}
      </span>
      {isBroken ? (
        <Button size="sm" onClick={follower.retry}>
          Try again
        </Button>
      ) : (
        !isSubmitting && <Meter value={isLoading ? engine.progress : share} className="shrink-0" />
      )}
      {isSubmitting ? (
        <Tooltip content="Stops following, and submits what is there">
          <Button size="sm" onClick={follower.stop}>
            Submit now
          </Button>
        </Tooltip>
      ) : (
        <IconButton
          icon={X}
          label="Stop, and keep what was followed so far"
          onClick={follower.stop}
        />
      )}
    </>
  );
}
