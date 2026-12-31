/** What people do with what they marked in the slices of a scan. Keys, panel and menus share it. */
import {
  ArrowDownToLine,
  ArrowUpToLine,
  CopyCheck,
  EyeOff,
  type LucideIcon,
  Undo2,
} from "lucide-react";
import type { EditorSession } from "../session";
import { isTrack, type Label, type Track } from "../types";
import type { Playback } from "../video/player";
import { shapeAt } from "../video/tracks";
import { stackOf } from "./cut";
import * as s from "./stack";
import type { Viewer } from "./viewer";

export interface Act {
  keys: string;
  label: string;
  icon: LucideIcon;
  /** Null when there is nothing to do here. */
  change: (track: Track, n: number, viewer: Viewer) => Track | null;
}

const sizeOf = ({ header }: Viewer) => [header.width, header.height] as const;

/** Only for masks and outlines, which are there slice by slice. */
const area =
  (change: Act["change"]): Act["change"] =>
  (track, n, viewer) =>
    s.isFilled(track) ? change(track, n, viewer) : null;

export const ACTS: Act[] = [
  {
    keys: "x",
    label: "Take it out of this slice",
    icon: EyeOff,
    change: area((track, n, { header }) =>
      shapeAt(track, n) ? s.without(track, n, header.slices) : null,
    ),
  },
  {
    keys: "y",
    label: "Copy it from the nearest slice",
    icon: CopyCheck,
    change: area((track, n, viewer) => {
      const slices = stackOf(track, viewer.header.slices);
      const [before, after] = [s.paintedBefore(slices, n), s.paintedAfter(slices, n)];
      const from = before === null || (after !== null && after - n < n - before) ? after : before;
      if (from === null || (slices.has(n) && !slices.get(n)!.computed)) return null;
      const { shape } = slices.get(from)!;
      return s.isArea(shape)
        ? s.painted(track, n, shape, viewer.header.slices, sizeOf(viewer))
        : null;
    }),
  },
  {
    keys: "d",
    label: "Forget what was drawn here",
    icon: Undo2,
    change: area((track, n, viewer) => s.unpainted(track, n, viewer.header.slices, sizeOf(viewer))),
  },
  {
    keys: "shift+home",
    label: "Nothing above this slice",
    icon: ArrowUpToLine,
    change: area((track, n, { header, down }) =>
      s.endedAt(track, n, down > 0 ? -1 : 1, header.slices),
    ),
  },
  {
    keys: "shift+end",
    label: "Nothing below this slice",
    icon: ArrowDownToLine,
    change: area((track, n, { header, down }) => s.endedAt(track, n, down, header.slices)),
  },
];

const chosen = (session: EditorSession): (Label & { data: Track })[] =>
  [...session.state.selected].flatMap((id) => {
    const label = session.state.labels.get(id);
    return label && isTrack(label.data) ? [label as Label & { data: Track }] : [];
  });

export const can = (act: Act, session: EditorSession, viewer: Viewer, n: number): boolean =>
  chosen(session).some(({ data }) => act.change(data, n, viewer) !== null);

export function run(act: Act, session: EditorSession, viewer: Viewer, n: number): void {
  session.change((draft) => {
    for (const label of chosen(session)) {
      const data = act.change(label.data, n, viewer);
      if (data) draft.put({ ...label, data } as Label);
    }
  });
}

/** Goes to the next slice in this direction on which somebody drew the selected labels, or any. */
export function toPainted(session: EditorSession, player: Playback, way: 1 | -1): void {
  const { labels, selected } = session.state;
  const about = selected.size
    ? [...selected].flatMap((id) => labels.get(id) ?? [])
    : labels.values();
  let best: number | null = null;
  for (const { data } of about) {
    if (!isTrack(data)) continue;
    const n = (way > 0 ? s.paintedAfter : s.paintedBefore)(stackOf(data, player.count), player.at);
    if (n !== null && (best === null || (best - n) * way > 0)) best = n;
  }
  if (best !== null) player.goto(best);
}
