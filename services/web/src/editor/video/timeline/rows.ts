/** What the timeline is made of: its rows, its scale, and what is under the pointer. */
import { FAMILY, widthOf } from "../../names";
import type { EditorState } from "../../session";
import type { Label, ObjectClass } from "../../types";
import { asTrack, framesOf, type Moment, type TrackLabel } from "../acts";
import type { Playback } from "../player";
import { endFrame, startFrame, stopsIn } from "../tracks";

export let NAMES = 152; // the column with the names
export let START = NAMES + 8; // where frame 0 is, with room for a mark on it
export let END = 16; // behind the last frame
export const RULER = 32;
export const WAVE = 34;
export let ROW = 22;
export const CLOSEST = 28; // pixels per frame

/** As wide as the names need, and on a phone rows as high as a finger. There is one timeline. */
export function fitTo(small: boolean, classes: Iterable<ObjectClass>): void {
  const names = Array.from(classes, ({ name, kinds }) =>
    kinds.some((kind) => kind !== "segment") ? `${name} 12` : name,
  );
  NAMES = widthOf(names, `12px ${FAMILY}`, 38, small ? [72, 132] : [120, 208]);
  START = NAMES + 8;
  END = small ? 16 : 36; // room for the button that zooms
  ROW = small ? 36 : 22;
}

export type Row =
  | {
      type: "moments";
      owner: ObjectClass;
      first: boolean;
      moments: Moment[];
      /** What a moment is linked to, by its id: "Pedestrian 2". */
      linked: ReadonlyMap<string, string>;
      ghost: boolean;
    }
  | { type: "track"; label: TrackLabel; name: string; number: number | null; color: string };

const FEW = 3; // classes of moments whose rows stand there empty, above tracks

/** The names of the tracks that relations join to moments. */
function linkedTo(
  labels: ReadonlyMap<string, Label>,
  nameOf: (id: string) => string,
  numbers: ReadonlyMap<string, number>,
): Map<string, string> {
  const linked = new Map<string, string>();
  for (const label of labels.values()) {
    if (label.kind !== "relation") continue;
    const ends = [labels.get(label.data.source), labels.get(label.data.target)];
    const moment = ends.find((l) => l?.kind === "segment");
    const object = ends.find((l) => l && l !== moment);
    if (!moment || !object) continue;
    const name = nameOf(object.class_id);
    const words = [name, numbers.get(object.id)].filter(Boolean).join(" ");
    linked.set(moment.id, [linked.get(moment.id), words].filter(Boolean).join(", "));
  }
  return linked;
}

/**
 * One row for each class of moments, more when some happen at the same time, then one for each
 * track, and at the end the labels of somebody else who is compared.
 */
export function rowsOf(
  { labels, workspace, comparing, activeClass }: EditorState,
  numbers: ReadonlyMap<string, number>,
  nameOf: (id: string) => string,
  fps: number,
): Row[] {
  const classes = new Map(workspace.label_schema.classes?.map((c) => [c.id, c]));
  const rows: Row[] = [];
  const linked = linkedTo(labels, nameOf, numbers);
  const forMoments = [...classes.values()].filter((c) => c.kinds.includes("segment"));
  const add = (all: Iterable<Label>, ghost: boolean) => {
    const moments = new Map<string, Moment[]>();
    const tracks: Row[] = [];
    for (const label of all) {
      const owner = classes.get(label.class_id);
      const track = asTrack(label);
      if (track)
        tracks.push({
          type: "track",
          label: track,
          name: nameOf(label.class_id),
          number: ghost ? null : (numbers.get(label.id) ?? null),
          color: owner?.color ?? "#808080",
        });
      else if (label.kind === "segment")
        moments.set(label.class_id, [...(moments.get(label.class_id) ?? []), label]);
    }
    for (const owner of forMoments) {
      const lanes = lanesOf(moments.get(owner.id) ?? [], fps);
      // Many empty rows would push the tracks out of view.
      const empty = !tracks.length || forMoments.length <= FEW || owner.id === activeClass;
      if (!lanes.length && !ghost && empty) lanes.push([]);
      lanes.forEach((lane, i) => {
        rows.push({ type: "moments", owner, first: i === 0, moments: lane, linked, ghost });
      });
    }
    rows.push(...tracks);
  };
  add(labels.values(), false);
  const other = workspace.others.find((o) => o.assignment_id === comparing);
  if (other) add(other.annotations as Label[], true);
  return rows;
}

/** Puts moments that overlap below each other. */
function lanesOf(moments: Moment[], fps: number): Moment[][] {
  const lanes: Moment[][] = [];
  for (const moment of moments.toSorted((a, b) => a.data.start_ms - b.data.start_ms)) {
    const start = startFrame(moment.data.start_ms, fps);
    const lane = lanes.find((l) => endFrame(l.at(-1)!.data.end_ms, fps) < start);
    if (lane) lane.push(moment);
    else lanes.push([moment]);
  }
  return lanes;
}

const SECONDS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];

/** Distances between the marks of the ruler, in frames: the ones with a label, and all. */
export function ticks(scale: number, fps: number, room: number): { major: number; minor: number } {
  const steps = [
    ...[1, 2, 5, 10, 20, 50].filter((n) => n <= fps / 2),
    ...SECONDS.map((s) => s * fps),
  ];
  const major = steps.find((s) => s * scale >= room) ?? steps.at(-1)!;
  // Marks in between only where they divide the distance evenly.
  const even = (s: number) => Math.abs(major / s - Math.round(major / s)) < 1e-6;
  const minor = steps.find((s) => s * scale >= 7 && even(s)) ?? major;
  return { major, minor };
}

export const PLACES = 180; // how many marks fit side by side on a phone

/** For each class, at which of these places something is there, and where something changes. */
export function marksOf(all: Iterable<Label>, player: Playback) {
  const lines = new Map<string, { classId: string; there: Set<number>; marks: Set<number> }>();
  const place = (frame: number) => Math.floor((frame / player.count) * PLACES);
  for (const label of all) {
    const frames = framesOf(label, player);
    if (!frames) continue;
    const { class_id: classId } = label;
    const own = lines.get(classId) ?? { classId, there: new Set(), marks: new Set() };
    lines.set(classId, own);
    const [first, last] = frames.map(place) as [number, number];
    for (let x = first; x <= last; x++) own.there.add(x);
    own.marks.add(first).add(last);
    // A tracker sets every frame, which says nothing about where to look.
    const track = asTrack(label)?.data;
    const set = track ? stopsIn(track) : [];
    if (set.length * 4 < frames[1] - frames[0])
      for (const frame of set) own.marks.add(place(frame));
  }
  return [...lines.values()];
}
