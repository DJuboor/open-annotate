/** What was followed of an object in one direction, and how it comes into its track. */
import type { Form } from "../../canvas/convert";
import type { Keyframe, Track } from "../../types";
import { attributesAt, isDrawn, shapeAt, type TrackShape, tidy, withKeyframe } from "../tracks";
import type { Plan } from "./plan";
import type { Order, Row } from "./run";
import { boxAround, carried } from "./shapes";
import { type Key, keyframesOf } from "./thin";
import type { Box } from "./tracker";

const LONG = 150; // frames after which the older keyframes do not change any more
const OPEN = 30; // and how many of the last ones still can

export class Stretch {
  /** The frame of the last keyframe with the object in view, to go on from there another time. */
  front: number;
  /** The last frame that was looked at. */
  private at: number;
  /** Where the object is at the start. */
  private readonly box: Box;
  /** Where a person drew it last, which says what it looks like. */
  private readonly drawn: Order["drawn"];
  /** Something was found, and not only the start. */
  isFound = false;
  /** In the order in which it was followed, and in time turned around when that was backwards. */
  private rows: Row[];
  private readonly kept: Keyframe[] = [];
  /** The box was followed to the end. */
  isFollowed = false;
  private isGone = false;
  /** The frame up to which outlines were made again, while that is done. */
  private remade: number | null = null;
  /** Frames from which its attributes are different. */
  private readonly notes: number[];

  /** What is drawn where it starts, or where it was seen last. */
  private readonly shape: TrackShape;
  /** What moves with the box: the same, or the last outline that was made again. */
  private latest: { shape: TrackShape; box: Box };
  /** A person said that it is gone there. */
  private readonly isHidden: boolean;

  /** What a person drew of it last, and in which frame. */
  readonly original: { frame: number; shape: TrackShape };

  /** @param before The track, whose attributes stay as they are. */
  constructor(
    readonly plan: Plan,
    private readonly before: Track,
    private readonly kind: Form["kind"],
  ) {
    const { keyframes } = before;
    const isSeen = (k: Keyframe) => isDrawn(k) && !k.hidden;
    const drawn =
      keyframes.findLast((k) => isSeen(k) && k.frame <= plan.from) ?? keyframes.find(isSeen);
    const shape = shapeAt(before, plan.from);
    this.isHidden = !shape;
    this.shape = tidy(shape ?? keyframes.findLast((k) => k.frame <= plan.from && !k.hidden)!.shape);
    this.original = drawn ?? { frame: plan.from, shape: this.shape };
    this.drawn = { frame: this.original.frame, box: boxAround(kind, this.original.shape) };
    const isHidden = this.isHidden;
    this.box = boxAround(kind, this.shape);
    this.latest = { shape: this.shape, box: this.box };
    this.front = this.at = plan.from;
    this.rows = [{ frame: plan.from * plan.way, box: isHidden ? null : this.box }];
    const said = (k: Keyframe | undefined) => JSON.stringify(k?.attributes ?? {});
    this.notes = before.keyframes.flatMap((k, i, all) =>
      i && said(k) !== said(all[i - 1]) ? [k.frame] : [],
    );
  }

  /** Nothing comes any more. */
  get isOver(): boolean {
    return this.isFollowed && (this.remade === null || !this.nextBox());
  }

  /** The last frame that is done. */
  get reached(): number {
    return this.remade === null || this.isOver ? this.at : this.remade;
  }

  /** From now on, outlines are made again in each box that was followed, or not any more. */
  remakes(isOn: boolean): void {
    this.remade = isOn ? this.plan.from : null;
  }

  /** The next box to make an outline in. */
  nextBox(): { frame: number; box: Box } | null {
    const next = this.rows.find(({ box }, i) => i && box);
    return next ? { frame: next.frame * this.plan.way, box: next.box! } : null;
  }

  /** Takes the outline that was made in the next box. Without one, the last one moves with it. */
  addOutline(made: TrackShape | null): void {
    const at = this.rows.findIndex(({ box }, i) => i && box);
    const { frame, box } = this.rows[at]!;
    const { way } = this.plan;
    const shape = tidy(made ?? carried(this.latest.shape, this.latest.box, box!));
    // It was out of view in between. Backwards, that begins behind this one.
    if (at > 1 && this.rows[0]!.box)
      this.kept.push(
        way > 0
          ? this.noted({ frame: this.rows[1]!.frame, shape: this.latest.shape, hidden: true })
          : this.noted({ frame: 1 - frame, shape, hidden: true }),
      );
    this.kept.push(this.noted({ frame: frame * way, shape, hidden: false }));
    this.latest = { shape, box: box! };
    this.remade = frame * way;
    this.rows = this.rows.slice(at);
  }

  /** What is asked for, from where it got to before. */
  order(job: number): Order {
    const { way, to } = this.plan;
    const front = this.front * way;
    this.rows = this.rows.filter((row) => row.frame <= front);
    const box = this.rows.at(-1)?.box ?? null;
    const from = { frame: this.front, box: box ?? this.box, isHidden: !box };
    return { job, drawn: this.drawn, from, to };
  }

  add(rows: readonly Row[], at: number, done: "end" | "gone" | null): void {
    this.at = at;
    this.rows.push(...rows.map(({ frame, box }) => ({ frame: frame * this.plan.way, box })));
    this.isFound ||= rows.some((row) => row.box);
    this.isFollowed = done !== null;
    this.isGone = done === "gone" || (this.isFollowed && !this.rows.at(-1)!.box);
  }

  /** What a model on the server said, which is not about boxes. */
  addKeyframes(keyframes: readonly Keyframe[], at: number, done: "end" | "gone" | null): void {
    this.at = at;
    this.kept.push(...keyframes.map((k) => this.noted(k)));
    this.isFound ||= keyframes.length > 0;
    this.isFollowed = done !== null;
    this.isGone = done === "gone";
  }

  private noted = ({ frame, shape, hidden }: Keyframe): Keyframe => ({
    ...{ frame, shape, hidden: hidden ?? false, computed: "followed" },
    attributes: attributesAt(this.before, frame) as Record<string, unknown>,
  });

  /** The keyframes after the start, in the order in which it was followed. */
  private keyframes(): Keyframe[] {
    // A brushed area does not move, so it is there as far as it was made again.
    const rows = this.kind === "mask" && !this.isOver ? [] : this.rows;
    const keys = keyframesOf(rows);
    if (rows[0]?.box) keys.shift(); // the start, or the last one that is kept
    const made = keys.map((key, i) => this.keyframe(key, keys[i + 1]));
    if (this.remade === null && this.rows.length > LONG) {
      const until = this.rows.at(-OPEN)!.frame;
      const last = keys.findLastIndex((k) => !k.hidden && k.frame <= until);
      if (last >= 0) {
        this.kept.push(...made.splice(0, last + 1));
        const { frame, box } = keys[last]!;
        this.rows = [{ frame, box }, ...this.rows.filter((row) => row.frame > frame)];
      }
    }
    return [...this.kept, ...made];
  }

  /** @param next The one that was followed after it: backwards, a gap begins behind that one. */
  private keyframe({ frame, box, hidden }: Key, next: Key | undefined): Keyframe {
    const isGap = hidden && this.plan.way < 0 && next;
    const at = isGap ? -next.frame + 1 : frame * this.plan.way;
    const shape = carried(this.latest.shape, this.latest.box, isGap ? next.box : box);
    return this.noted({ frame: at, shape, hidden });
  }

  /** The track with what was followed up to now, in place of what was followed there before. */
  into(track: Track): Track {
    const { from, to, way, isBound } = this.plan;
    const isOver = this.isOver;
    const reached = isOver ? to : this.kind === "mask" ? this.reached : this.at;
    const isBefore = (a: number, b: number) => (b - a) * way > 0;
    const isInside = ({ frame }: Keyframe) => isBefore(from, frame) && !isBefore(reached, frame);
    const kept = track.keyframes.filter((k) => isDrawn(k) || !isInside(k));
    const isLast = !kept.some((k) => isBefore(reached, k.frame));
    // Between two that a person drew it moves evenly when nothing was found.
    const found = this.isFound || this.isHidden ? this.keyframes() : [];
    while (isLast && found.at(-1)?.hidden) found.pop();
    const last = found.at(-1);
    this.front = found.findLast((k) => !k.hidden)?.frame ?? from;
    if (!last && !isOver) return track;
    // What comes after it is different now, and it has to stay where it is here.
    const isChanged = last || kept.length < track.keyframes.length;
    if (isChanged && !kept.some((k) => k.frame === from))
      found.unshift(this.noted({ frame: from, shape: this.shape, hidden: false }));
    if (last && isBound && this.isGone) {
      // It is gone up to where a person drew it again, or from where they drew it before.
      if (last.hidden && way < 0) found.pop();
      if (way < 0 ? last.frame !== to || last.hidden : !last.hidden && last.frame !== to)
        found.push(this.noted({ ...last, frame: way > 0 ? last.frame + 1 : to, hidden: true }));
    }
    const keyframes = [...kept, ...found].sort((a, b) => a.frame - b.frame);
    const made = this.withNotes({ ...track, keyframes });
    return way > 0 && isLast ? { ...made, end_frame: this.endOf(track, last) } : made;
  }

  /** Until it was followed to the end, a track ends where the object was seen last. */
  private endOf(track: Track, last: Keyframe | undefined): number | null {
    const { from, end } = this.plan;
    if (this.isOver && !this.isGone) return end;
    if (last) return last.frame;
    // What a person drew stands still when nothing was found after it, and what they hid is gone.
    const start = track.keyframes.find((k) => k.frame === from);
    return start && !isDrawn(start) ? from : end;
  }

  /** Where an attribute changed, it still does. */
  private withNotes(track: Track): Track {
    const { from, way } = this.plan;
    const isDone = (frame: number) => (frame - from) * way > 0 && (this.front - frame) * way > 0;
    return this.notes.filter(isDone).reduce((made, frame) => {
      if (made.keyframes.some((k) => k.frame === frame)) return made;
      return withKeyframe(made, frame, { attributes: { ...attributesAt(this.before, frame) } });
    }, track);
  }
}
