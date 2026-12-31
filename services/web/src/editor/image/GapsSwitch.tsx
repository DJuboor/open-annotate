/** Finds the pixels that nobody labeled, where every one of them should belong to something. */
import { useShortcuts } from "@/lib/shortcuts";
import { Checkbox, TextButton } from "@/ui";
import type { Board } from "../canvas/board";
import { useBoardState } from "../canvas/Canvas";
import { shareLeft } from "../canvas/gaps";
import { useEditor } from "../context";

const useIsUseful = () =>
  useEditor((s) =>
    (s.workspace.label_schema.classes ?? []).some((c) =>
      c.kinds.some((k) => k === "polygon" || k === "mask"),
    ),
  );

/** The setting, among those for how things look. */
export function GapsSwitch({ board }: { board: Board }) {
  const on = useBoardState(board, (s) => s.gaps !== null);
  if (!useIsUseful()) return null;
  return (
    <Checkbox checked={on} onChange={(on) => board.showGaps(on)}>
      Darken what is labeled, to find gaps
    </Checkbox>
  );
}

/** How much is left, over the picture. */
export function GapsLeft({ board }: { board: Board }) {
  const share = useBoardState(board, (s) => s.gaps);
  const isUseful = useIsUseful();
  useShortcuts(
    [
      {
        keys: "u",
        label: "Darken what is labeled, to find gaps",
        group: "View",
        run: () => board.showGaps(board.state.gaps === null),
      },
    ],
    isUseful,
  );
  if (share === null) return null;
  return (
    <p className="flex items-center gap-3 rounded-md bg-raised px-3 py-1.5 text-small shadow-pop">
      <span className="num">
        {share ? `${shareLeft(share)} is not labeled yet` : "Every pixel is labeled"}
      </span>
      <TextButton onClick={() => board.showGaps(false)}>Done</TextButton>
    </p>
  );
}
