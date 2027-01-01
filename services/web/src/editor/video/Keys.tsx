/** Every key that only the video editor has. They win over those of the canvas. */
import { useShortcuts } from "@/lib/shortcuts";
import type { Board } from "../canvas/board";
import { useEditor, useSession } from "../context";
import { say } from "../say";
import { isSuggestion } from "../types";
import { asTrack, endMoment, here, markFrame, momentClass, startMoment } from "./acts";
import { usePlayer } from "./context";
import type { Follower } from "./follow/follower";
import { ActKeys, PlayKeys } from "./PlayKeys";
import type { Playback } from "./player";

export function Keys({
  board,
  player,
  follower,
}: {
  board: Board;
  player: Playback;
  follower: Follower | null;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const marking = usePlayer(player, (s) => s.moment !== null);

  const nudge = (keys: string, dx: number, dy: number, label?: string) => ({
    keys: [`alt+${keys}`, `alt+shift+${keys}`],
    label,
    group: "Editing",
    repeat: true,
    run: (e: KeyboardEvent) => board.nudge(dx * (e.shiftKey ? 10 : 1), dy * (e.shiftKey ? 10 : 1)),
  });
  useShortcuts(
    [
      ...(follower
        ? [
            {
              keys: "a",
              label: "Follow from here",
              group: "Tracks",
              run: () => follower.run(here(session, player), 1),
            },
            {
              keys: "shift+a",
              label: "Follow back from here, to where it came into view",
              group: "Tracks",
              run: () => follower.run(here(session, player), -1),
            },
          ]
        : []),
      ...(momentClass(session)
        ? [
            {
              keys: "i",
              label: "A moment starts here",
              group: "Moments",
              run: () => startMoment(session, player),
            },
            {
              keys: "o",
              label: "It ends here",
              group: "Moments",
              run: () => endMoment(session, player),
            },
            {
              keys: "shift+x",
              label: "Mark only this frame, such as a cut",
              group: "Moments",
              run: () => markFrame(session, player),
            },
          ]
        : []),
      {
        keys: ["delete", "backspace"],
        label: "Delete the whole label, or take back a point",
        group: "Editing",
        repeat: true,
        run: (e) => {
          if (board.back() || e.repeat) return;
          const before = session.state.labels;
          board.delete();
          const long = [...before.values()].filter(
            (l) =>
              !session.state.labels.has(l.id) &&
              !isSuggestion(l) && // these go one after the other
              (asTrack(l)?.data.keyframes.length ?? 0) > 1,
          );
          if (long.length)
            say(
              session,
              long.length > 1
                ? `Deleted ${long.length} tracks in all frames`
                : "Deleted the track in all frames",
              { undo: true },
            );
        },
      },
      nudge("arrowleft", -1, 0, "Move by a pixel, with Shift by ten"),
      nudge("arrowright", 1, 0),
      nudge("arrowup", 0, -1),
      nudge("arrowdown", 0, 1),
    ],
    !readOnly,
  );
  useShortcuts([{ keys: "escape", run: () => player.set({ moment: null }) }], marking);
  return (
    <>
      <PlayKeys player={player} />
      <ActKeys player={player} />
    </>
  );
}
