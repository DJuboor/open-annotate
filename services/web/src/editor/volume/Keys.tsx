/** The keys of a stack of slices. They win over those of the canvas. */
import { useShortcuts } from "@/lib/shortcuts";
import { useEditor, useSession } from "../context";
import type { Playback } from "../video/player";
import { ACTS, run, toPainted } from "./acts";
import type { Follower } from "./follow";
import { FOLLOW } from "./Next";
import type { Viewer } from "./viewer";

export function SliceKeys({
  viewer,
  player,
  follower,
  onLarge,
  nudge,
}: {
  viewer: Viewer;
  player: Playback;
  follower: Follower;
  /** Left out where the key does something else. */
  onLarge: (() => void) | null;
  nudge: (dx: number, dy: number) => void;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const go = (keys: string | string[], label: string, by: number) => ({
    keys,
    label,
    group: "Slices",
    repeat: true,
    run: () => player.step(by * viewer.down),
  });
  const move = (keys: string, dx: number, dy: number, label?: string) => ({
    keys: [`alt+${keys}`, `alt+shift+${keys}`],
    label,
    group: "Editing",
    repeat: true,
    run: (e: KeyboardEvent) => nudge(dx * (e.shiftKey ? 10 : 1), dy * (e.shiftKey ? 10 : 1)),
  });
  useShortcuts([
    go(["arrowdown", "arrowright"], "Next slice down", 1),
    go(["arrowup", "arrowleft"], "Next slice up", -1),
    go(["shift+arrowdown", "shift+arrowright", "pagedown"], "10 slices down", 10),
    go(["shift+arrowup", "shift+arrowleft", "pageup"], "10 slices up", -10),
    {
      keys: "home",
      label: "To the top",
      group: "Slices",
      run: () => player.goto(viewer.down > 0 ? 0 : player.count - 1),
    },
    {
      keys: "end",
      label: "To the bottom",
      group: "Slices",
      run: () => player.goto(viewer.down > 0 ? player.count - 1 : 0),
    },
    {
      keys: ".",
      label: "Down to the next slice that somebody drew on",
      group: "Slices",
      repeat: true,
      run: () => toPainted(session, player, viewer.down),
    },
    {
      keys: ",",
      label: "Up to the next one",
      group: "Slices",
      repeat: true,
      run: () => toPainted(session, player, viewer.down > 0 ? -1 : 1),
    },
    ...(onLarge
      ? [{ keys: "z", label: "Make another plane large, and back", group: "View", run: onLarge }]
      : []),
  ]);
  useShortcuts(
    [
      {
        keys: "a",
        label: FOLLOW,
        group: "Slices",
        run: () => {
          const [id] = session.state.selected;
          const label = session.state.labels.get(id ?? "");
          if (follower.store.getState().busy) follower.cancel();
          else if (follower.can(label)) void follower.run(label);
        },
      },
      ...ACTS.map((act) => ({
        keys: act.keys,
        label: act.label,
        group: "Slices",
        run: () => run(act, session, viewer, player.at),
      })),
      move("arrowleft", -1, 0, "Move by a pixel, with Shift by ten"),
      move("arrowright", 1, 0),
      move("arrowup", 0, -1),
      move("arrowdown", 0, 1),
    ],
    !readOnly,
  );
  return null;
}
