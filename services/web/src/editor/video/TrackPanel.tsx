/** What the inspector says about a track or a moment, and what can be done with it right now. */
import { Ellipsis, History, LoaderCircle, WandSparkles } from "lucide-react";

import { clock, plural } from "@/lib/format";
import { Button, IconButton, Input, Menu, Tooltip } from "@/ui";
import { useEditor, useSession } from "../context";
import type { Label } from "../types";
import { ACTS, asTrack, framesOf, type Here, here, keyOf, type Moment } from "./acts";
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

export function LabelDetails({
  label,
  player,
  follow,
}: {
  label: Label;
  player: Playback;
  follow: Follows | null;
}) {
  if (label.kind === "segment") return <MomentDetails label={label} player={player} />;
  if (!asTrack(label))
    return <p className="text-caption text-ink-3">In the same place in the whole video</p>;
  return (
    <>
      <Position label={label} player={player} />
      <TrackActs player={player} follow={follow} />
    </>
  );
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
      ? "Not in this frame"
      : !shapeAt(track, frame)
        ? `Out of view${after ? ` until frame ${after.frame}` : ""}`
        : isFollowed && drawn
          ? `Followed from keyframe ${drawn.frame}`
          : before?.frame === frame
            ? "This frame is a keyframe"
            : after && !after.hidden && !jumps
              ? `Between keyframes ${before!.frame} and ${after.frame}`
              : `As in keyframe ${before!.frame}`;
  return (
    <div className="num text-caption text-ink-3">
      <p>
        Frames {first} to {last}, {plural(track.keyframes.filter(isDrawn).length, "keyframe")}
      </p>
      <p className="text-ink-2">{where}</p>
      {jumps && label.kind !== "mask" && (
        <p>It has other points in keyframe {after.frame}, so it does not move in between.</p>
      )}
    </div>
  );
}

/** Hiding, ending and joining, which every other track needs. The rest is in a menu beside them. */
const OFTEN = new Set(["x", "w", "u"]);

/** What is possible with the selected tracks at this frame. */
export function TrackActs({ player, follow }: { player: Playback; follow: Follows | null }) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  usePlayer(player, (s) => s.calm);
  if (readOnly) return null;
  const at = here(session, player);
  const possible = ACTS.filter((act) => act.can(at));
  const others = possible.filter((act) => !OFTEN.has(act.keys));
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {possible
        .filter((act) => OFTEN.has(act.keys))
        .map((act) => (
          <Tooltip key={act.keys} content={act.label(at)} keys={keyOf(act, player)}>
            <Button size="xs" icon={act.icon} onClick={() => act.run(at)}>
              {act.label(at)}
            </Button>
          </Tooltip>
        ))}
      {follow && (follow.busy || follow.can(at)) && (
        <Tooltip content={follow.hint} keys="a">
          <Button
            size="xs"
            icon={follow.busy ? LoaderCircle : WandSparkles}
            disabled={follow.busy}
            onClick={() => follow.run(at)}
          >
            {follow.busy ? "Following" : "Follow from here"}
          </Button>
        </Tooltip>
      )}
      {follow?.back?.can(at) && (
        <Tooltip content="Finds it in the frames before this one" keys="shift+a">
          <Button size="xs" icon={History} onClick={() => follow.back!.run(at)}>
            Follow back
          </Button>
        </Tooltip>
      )}
      {others.length > 0 && (
        <Menu
          trigger={
            <IconButton icon={Ellipsis} label="More to do with it" size="xs" variant="secondary" />
          }
          items={others.map((act) => ({
            label: act.label(at),
            icon: act.icon,
            keys: keyOf(act, player),
            onSelect: () => act.run(at),
          }))}
        />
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
