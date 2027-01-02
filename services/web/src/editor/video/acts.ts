/** What people do with tracks and moments. The keys, the panel and the timeline menu share it. */
import {
  CircleStop,
  CopyCheck,
  Diamond,
  EyeOff,
  type LucideIcon,
  Merge,
  MoveHorizontal,
  Scissors,
  Sparkle,
  StepForward,
} from "lucide-react";
import { count, plural } from "@/lib/format";
import { toast } from "@/ui";
import type { Projection } from "../canvas/board";
import { boundsOf, type Form } from "../canvas/convert";
import { areaOf, overlapOf } from "../canvas/tools/smart/search";
import { say } from "../say";
import type { EditorSession } from "../session";
import { isTrack, type Label, type LabelOf, newId, type Track, type TrackKind } from "../types";
import { cleared, stretched } from "./corrections";
import type { Playback } from "./player";
import * as t from "./tracks";

export type TrackLabel = LabelOf<TrackKind, Track>;
export type Moment = LabelOf<"segment">;

export const asTrack = (label: Label | undefined): TrackLabel | null =>
  label && isTrack(label.data) ? (label as TrackLabel) : null;

/** The tracks that are selected, opened by the player, and the frame that people are at. */
export interface Here {
  session: EditorSession;
  player: Playback;
  frame: number;
  tracks: TrackLabel[];
  /** The moments that are selected, by their time. */
  moments: Moment[];
}

export function here(session: EditorSession, player: Playback, frame = player.at): Here {
  const { selected, labels } = session.state;
  const tracks = [...selected].flatMap((id) => {
    const track = asTrack(labels.get(id));
    return track ? [{ ...track, data: player.open(track.data) } as TrackLabel] : [];
  });
  const moments = [...selected]
    .flatMap((id) => {
      const label = labels.get(id);
      return label?.kind === "segment" ? [label] : [];
    })
    .sort((a, b) => a.data.start_ms - b.data.start_ms);
  return { session, player, frame, tracks, moments };
}

export interface Act {
  keys: string;
  label: (at: Here) => string;
  icon: LucideIcon;
  can: (at: Here) => boolean;
  run: (at: Here) => void;
}

/** The key of an act in this editor. */
export const keyOf = (act: Act, player: Playback): string => player.keys[act.keys] ?? act.keys;

/** Something that changes each selected track by itself. null means there is nothing to do. */
function each(
  keys: string,
  icon: LucideIcon,
  label: Act["label"],
  change: (track: Track, frame: number) => Track | null,
): Act {
  return {
    keys,
    icon,
    label,
    can: ({ tracks, frame }) => tracks.some(({ data }) => change(data, frame) !== null),
    run: ({ session, player, tracks, frame }) =>
      session.change((draft) => {
        for (const label of tracks) {
          const data = change(label.data, frame);
          if (data) draft.put({ ...label, data: player.close(data) } as Label);
        }
      }),
  };
}

const inView = ({ tracks, frame }: Here) => tracks.some(({ data }) => t.shapeAt(data, frame));

export const ACTS: Act[] = [
  each(
    "x",
    EyeOff,
    (at) => (inView(at) || !at.tracks.length ? "Hide from here" : "Show from here"),
    (track, frame) => t.hideFrom(track, frame) ?? t.showFrom(track, frame),
  ),
  each("w", CircleStop, () => "End here", t.endAt),
  each("shift+w", StepForward, () => "Continue to the end", t.toTheEnd),
  each(
    "y",
    CopyCheck,
    () => "Copy the last keyframe here",
    (track, frame) => {
      const before = track.keyframes.findLast((k) => k.frame < frame && !k.hidden && t.isDrawn(k));
      return before && t.shapeAt(track, frame)
        ? t.withKeyframe(track, frame, { shape: before.shape, hidden: false })
        : null;
    },
  ),
  each("d", Diamond, () => "Delete this keyframe", t.withoutKeyframe),
  {
    keys: "z",
    icon: MoveHorizontal,
    label: () => "Move the frames around it too",
    can: (at) => stretched(at) !== null,
    run(at) {
      const data = stretched(at);
      const [label] = at.tracks;
      if (data && label) at.session.update(label.id, { data: at.player.close(data) });
    },
  },
  {
    keys: "shift+d",
    icon: Sparkle,
    label: () => "Clear keyframes nobody needs",
    can: ({ tracks, player }) =>
      tracks.some(({ data }) => {
        // Only worth offering where there are many. Going through all of them is for the key.
        const first = t.firstFrame(data);
        const frames = (data.end_frame ?? player.count - 1) - first + 1;
        return data.keyframes.length > 12 && data.keyframes.length * 4 > frames;
      }),
    run(at) {
      let [before, after, off] = [0, 0, 0];
      at.session.change((draft) => {
        for (const label of at.tracks) {
          const found = cleared(at, label);
          before += label.data.keyframes.length;
          after += (found?.data ?? label.data).keyframes.length;
          off = Math.max(off, found?.off ?? 0);
          if (found) draft.put({ ...label, data: at.player.close(found.data) } as Label);
        }
      });
      if (after === before) return void toast("Every keyframe is needed here");
      const inMeters = at.tracks[0]!.kind === "cuboid";
      const most = inMeters ? `${off} m` : plural(Math.ceil(off), "pixel");
      say(
        at.session,
        `Kept ${count(after)} of ${count(before)} keyframes. Nothing moved by more than ${most}`,
        { undo: true },
      );
    },
  },
  {
    keys: "t",
    icon: Scissors,
    label: () => "Split here",
    can: ({ tracks, moments, player, frame }) =>
      tracks.length + moments.length === 1 &&
      (moments[0]
        ? isInside(moments[0], t.msOf(frame, player.fps))
        : t.splitAt(tracks[0]!.data, frame) !== null),
    run({ session, player, tracks: [label], moments: [moment], frame }) {
      if (moment) return splitMoment(session, moment, t.msOf(frame, player.fps));
      const parts = label && t.splitAt(label.data, frame);
      if (!parts) return;
      const id = newId();
      session.change((draft) => {
        draft.put({ ...label, data: player.close(parts[0]) } as Label);
        draft.put({ ...label, id, data: player.close(parts[1]) } as Label);
      });
      session.select([id]);
    },
  },
  {
    keys: "u",
    icon: Merge,
    label: ({ moments }) => (moments.length ? "Join into one" : "Join into one track"),
    can: ({ tracks, moments }) =>
      moments.length
        ? !tracks.length && moments.length > 1
        : tracks.length > 1 && tracks.every((l) => l.kind === tracks[0]!.kind),
    run: ({ session, player, tracks, moments }) =>
      moments.length ? joinMoments(session, moments) : join(session, player, tracks),
  },
];

/** Makes one track of several. Relations of the others move to it. */
function join(session: EditorSession, player: Playback, [first, ...others]: TrackLabel[]): void {
  if (!first) return;
  const gone = new Set(others.map((l) => l.id));
  const to = (id: string) => (gone.has(id) ? first.id : id);
  const { labels } = session.state;
  session.change((draft) => {
    for (const label of labels.values()) {
      if (label.kind !== "relation") continue;
      const [source, target] = [to(label.data.source), to(label.data.target)];
      if (source === label.data.source && target === label.data.target) continue;
      if (source === target) draft.remove(label.id);
      else draft.put({ ...label, data: { source, target } });
    }
    const data = player.close(others.map((l) => l.data).reduce(t.joined, first.data));
    draft.put({ ...first, data } as Label);
    for (const id of gone) draft.remove(id);
  });
  session.select([first.id]);
}

// --- Moments ---------------------------------------------------------------------------------

const isInside = ({ data }: Moment, ms: number): boolean => data.start_ms < ms && ms < data.end_ms;

/** The second part begins with the frame on screen. */
function splitMoment(session: EditorSession, label: Moment, ms: number): void {
  const id = newId();
  session.change((draft) => {
    draft.put({ ...label, data: { ...label.data, end_ms: ms } });
    draft.put({ ...label, id, data: { ...label.data, start_ms: ms } });
  });
  session.select([id]);
}

function joinMoments(session: EditorSession, moments: Moment[]): void {
  const [first] = moments;
  const end_ms = Math.max(...moments.map((m) => m.data.end_ms));
  session.merge(
    moments.map((m) => m.id),
    { kind: "segment", data: { ...first!.data, end_ms } },
  );
}

/** The class for new moments: the active one, or the first that marks moments. */
export function momentClass(session: EditorSession) {
  const { workspace, activeClass } = session.state;
  const able = workspace.label_schema.classes?.filter((c) => c.kinds.includes("segment")) ?? [];
  return able.find((c) => c.id === activeClass) ?? able[0] ?? null;
}

/** Marks from one frame to another, both inclusive. */
export function addMoment(
  session: EditorSession,
  { fps }: Playback,
  class_id: string,
  a: number,
  b: number,
): void {
  const owner = session.state.workspace.label_schema.classes?.find((c) => c.id === class_id);
  const attributes = Object.fromEntries(
    (owner?.attributes ?? []).flatMap((x) => (x.default != null ? [[x.id, x.default]] : [])),
  );
  const data = { start_ms: t.msOf(Math.min(a, b), fps), end_ms: t.msOf(Math.max(a, b) + 1, fps) };
  session.select([session.add({ class_id, kind: "segment", data, attributes })]);
}

/** Marks a single frame, such as the first one after a cut. */
export function markFrame(session: EditorSession, player: Playback): void {
  const owner = momentClass(session);
  if (owner) addMoment(session, player, owner.id, player.at, player.at);
}

export function startMoment(session: EditorSession, player: Playback): void {
  const owner = momentClass(session);
  if (owner) player.set({ moment: { class_id: owner.id, frame: player.at } });
}

/** Ends the moment that was started, or else the one that is selected. */
export function endMoment(session: EditorSession, player: Playback): void {
  const { moment } = player.state;
  if (moment) {
    player.set({ moment: null });
    addMoment(session, player, moment.class_id, moment.frame, player.at);
    return;
  }
  const [id, more] = session.state.selected;
  const label = id && !more ? session.state.labels.get(id) : undefined;
  if (label?.kind !== "segment") return;
  const end_ms = t.msOf(player.at + 1, player.fps);
  if (end_ms > label.data.start_ms) session.update(label.id, { data: { ...label.data, end_ms } });
}

/** Labels as they come into view, one after the other. */
export function inTime(labels: Iterable<Label>, player: Playback): Label[] {
  const first = (label: Label) => framesOf(label, player)?.[0] ?? 0;
  return [...labels].sort((a, b) => first(a) - first(b));
}

// --- Finding the way -------------------------------------------------------------------------

/** From which to which frame a label lives, inclusive. null when it is there all the time. */
export function framesOf(label: Label, { fps, count }: Playback): [number, number] | null {
  if (label.kind === "segment")
    return [t.startFrame(label.data.start_ms, fps), t.endFrame(label.data.end_ms, fps)];
  const track = asTrack(label);
  return track ? [t.firstFrame(track.data), track.data.end_frame ?? count - 1] : null;
}

const LOOKS = 24; // so many frames are looked at
/**
 * The frame, or the slice of a scan, in which it shows best how these labels differ: where they lie
 * on each other least, and where they are all the same, where most of them is to be seen.
 */
export function frameToJudge(
  labels: readonly Label[],
  player: Playback,
  read: (frame: number) => Projection,
): number | null {
  const spans = labels.flatMap((l) => (framesOf(l, player) ? [framesOf(l, player)!] : []));
  if (!spans.length) return null;
  const from = Math.max(0, Math.min(...spans.map(([first]) => first)));
  const to = Math.min(player.count - 1, Math.max(...spans.map(([, last]) => last)));
  let best = { frame: from, same: Infinity, area: 0 };
  for (let i = 0; i < LOOKS; i++) {
    const frame = Math.round(from + ((to - from) * i) / (LOOKS - 1));
    const at = read(frame);
    const all = labels.map((l) => {
      const data = at.read(l);
      return data && boundsOf({ kind: l.kind, data } as Form);
    });
    const seen = all.filter((b) => b !== null);
    if (!seen.length) continue;
    const [one] = seen;
    const least = Math.min(...all.map((b) => (b ? overlapOf(one!, b) : 0)));
    const same = Math.round(least * 20) / 20;
    const area = Math.max(...seen.map(areaOf));
    if (same < best.same || (same === best.same && area > best.area)) best = { frame, same, area };
  }
  return best.frame;
}

/** Goes to the next or previous keyframe that somebody drew, in what is selected or in anything. */
export function toKeyframe(session: EditorSession, player: Playback, way: 1 | -1): void {
  const { labels, selected } = session.state;
  const { at } = player;
  let best: number | null = null;
  const consider = (frame: number) => {
    if ((frame - at) * way > 0 && (best === null || (best - frame) * way > 0)) best = frame;
  };
  for (const label of selected.size
    ? [...selected].map((id) => labels.get(id)!)
    : labels.values()) {
    const track = asTrack(label);
    if (track) {
      const { data } = track;
      for (const frame of t.stopsIn(data)) consider(frame);
      if (data.end_frame != null && !data.keyframes.every(t.isDrawn)) consider(data.end_frame);
    } else for (const frame of framesOf(label, player) ?? []) consider(frame);
  }
  if (best !== null) player.goto(best);
}
