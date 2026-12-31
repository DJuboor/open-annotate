/** The keys for time and for tracks, in videos and in drives. */
import { useEffect } from "react";
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import { ACTS, here, keyOf, toKeyframe } from "./acts";
import type { Playback } from "./player";

const SPACE_ONLY = "[type=checkbox], [type=radio], [role=checkbox], [role=switch], [role=radio]";

export function PlayKeys({ player }: { player: Playback }) {
  const session = useSession();
  useEffect(() => {
    const release = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || event.key === "ArrowRight") player.release();
    };
    window.addEventListener("keyup", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", release);
    };
  }, [player]);

  const arrow = (keys: string, way: 1 | -1, label: string) => ({
    keys,
    label,
    group: "Video",
    repeat: true,
    run: (event: KeyboardEvent) => (event.repeat ? player.hold(way) : player.step(way)),
  });
  const go = (keys: string, label: string, run: () => void, repeat = false) => ({
    keys,
    label,
    group: "Video",
    repeat,
    run,
  });
  useShortcuts([
    {
      keys: "space",
      label: "Play or pause",
      group: "Video",
      run: ({ target }) => {
        // Enter presses buttons too, but these know only space.
        if (target instanceof HTMLElement && target.matches(SPACE_ONLY)) target.click();
        else player.toggle();
      },
    },
    arrow("arrowright", 1, "Next frame, hold to go on"),
    arrow("arrowleft", -1, "Previous frame, hold to go back"),
    go("shift+arrowright", "10 frames further", () => player.step(10), true),
    go("shift+arrowleft", "10 frames back", () => player.step(-10), true),
    go(".", "A second further", () => player.step(Math.round(player.fps)), true),
    go(",", "A second back", () => player.step(-Math.round(player.fps)), true),
    ...(player.loopAround
      ? [go("shift+space", "Loop what happens around this frame", () => player.loopAround?.())]
      : []),
    go("arrowdown", "Next keyframe", () => toKeyframe(session, player, 1), true),
    go("arrowup", "Previous keyframe", () => toKeyframe(session, player, -1), true),
    go("j", "Play backwards, again for faster", () => player.shuttle(-1)),
    go("k", "Pause", () => player.pause()),
    go("l", "Play, again for faster", () => player.shuttle(1)),
    go("home", "First frame", () => player.goto(0)),
    go("end", "Last frame", () => player.goto(player.count - 1)),
  ]);
  return null;
}

/** What is done with the selected tracks at this frame. */
export function ActKeys({ player }: { player: Playback }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  useShortcuts(
    ACTS.map((act) => ({
      keys: keyOf(act, player),
      label: { x: "Hide from here, or show again" }[act.keys] ?? act.label(here(session, player)),
      group: "Tracks",
      run: () => {
        const at = here(session, player);
        if (act.can(at)) act.run(at);
      },
    })),
    !readOnly,
  );
  return null;
}
