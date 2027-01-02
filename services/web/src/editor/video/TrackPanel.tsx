/** What can be said about a track or a moment. */
import { clock, plural } from "@/lib/format";
import { Input } from "@/ui";
import { useEditor, useSession } from "../context";
import type { Label } from "../types";
import { asTrack, framesOf, type Here, type Moment } from "./acts";
import { usePlayer } from "./context";
import type { Playback } from "./player";
import { indexAt, isDrawn, movesTo, shapeAt } from "./tracks";

/** What can follow an object from here: a model in videos, its points in drives. */
export interface Follows {
  busy: boolean;
  hint: string;
  can: (at: Here) => boolean;
  run: (at: Here) => void;
  /** The same in the other direction. */
  back?: Pick<Follows, "can" | "run">;
}

/** Whether the shape on screen is a keyframe, or where it comes from. */
export function Position({ label, player }: { label: Label; player: Playback }) {
  const frame = usePlayer(player, (s) => s.calm);
  const track = asTrack(label)!.data;
  const [first, last] = framesOf(label, player)!;
  const at = indexAt(track, frame);
  const before = track.keyframes[at];
  const after = track.keyframes[at + 1];
  const jumps =
    before && after && !before.hidden && !after.hidden && !movesTo(before.shape, after.shape);
  const isFollowed =
    !!before && (!isDrawn(before) || (before.frame < frame && !!after && !isDrawn(after)));
  const drawn =
    track.keyframes.findLast((k) => isDrawn(k) && k.frame <= frame) ??
    track.keyframes.find(isDrawn);
  const where =
    frame < first || frame > last
      ? "Not here"
      : !shapeAt(track, frame)
        ? `Out of view${after ? ` until frame ${after.frame}` : ""}`
        : isFollowed && drawn
          ? `Followed from ${drawn.frame}`
          : before?.frame === frame
            ? "A keyframe"
            : after && !after.hidden && !jumps
              ? `Between ${before!.frame} and ${after.frame}`
              : `As in ${before!.frame}`;
  return (
    <div className="num text-caption text-ink-3">
      <p>
        Frames {first} to {last}, {plural(track.keyframes.filter(isDrawn).length, "keyframe")}
      </p>
      <p className="text-ink-2">{where}</p>
      {jumps && label.kind !== "mask" && (
        <p>Other points in {after.frame}, so it does not move in between</p>
      )}
    </div>
  );
}

/** What happens in a moment, in words. */
export function MomentText({ label, className }: { label: Moment; className?: string }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const { data } = label;
  const write = (text: string) =>
    session.update(label.id, { data: { ...data, text: text || null } }, `text:${label.id}`);
  return (
    <Input
      size="sm"
      aria-label="Text"
      placeholder="Text"
      disabled={readOnly}
      value={data.text ?? ""}
      onChange={(e) => write(e.target.value)}
      className={className}
    />
  );
}

export function MomentDetails({ label, player }: { label: Moment; player: Playback }) {
  const { start_ms, end_ms } = label.data;
  const [first, last] = framesOf(label as Label, player)!;
  return (
    <>
      <MomentText label={label} />
      <p className="num text-caption text-ink-3">
        {clock(start_ms, 2)} to {clock(end_ms, 2)}, frames {first} to {last}
      </p>
    </>
  );
}

/** Which frames a label is in, for the list. */
export function whereabouts(label: Label, player: Playback): string {
  const frames = framesOf(label, player);
  if (!frames) return "";
  if (label.kind === "segment" && label.data.text) return label.data.text;
  return `${frames[0]}–${frames[1]}`;
}
