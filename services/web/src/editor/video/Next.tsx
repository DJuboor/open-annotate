/** What comes next in a video, for the bar below it, and what can be done with tracks and moments. */
import {
  ChevronsRight,
  CircleStop,
  History,
  type LucideIcon,
  ScanSearch,
  WandSparkles,
} from "lucide-react";
import { type ComponentProps, useMemo, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { clock } from "@/lib/format";
import { Button, IconButton, Tooltip } from "@/ui";
import { BoardNext } from "../canvas/Next";
import type { RestTool } from "../canvas/tools/rest";
import { useClasses, useEditor, useSession } from "../context";
import { Attributes, Card, Exact, useChosen } from "../panels";
import type { Label } from "../types";
import { ACTS, asTrack, endMoment, framesOf, here, type Moment, startMoment } from "./acts";
import { usePlayer } from "./context";
import { Following } from "./follow/Following";
import type { Follower, FollowState } from "./follow/follower";
import { MomentBar } from "./MomentBar";
import type { Playback, Player } from "./player";
import { attributesAtFrame } from "./projection";
import { useStretch } from "./StretchBar";
import { MomentDetails, MomentText, Position } from "./TrackPanel";

/** Something to do, as a button or in a menu. */
interface Entry {
  label: string;
  icon: LucideIcon;
  keys: string;
  onSelect: () => void;
}

const NOTHING = createStore<FollowState>()(() => ({
  ...{ isOn: false, objects: 0, share: 0, isBroken: false, isSubmitting: false },
}));
const never = () => () => {};

/** Everything that can be done here with what is selected. */
export function useActs(
  player: Player | null,
  follower: Follower | null,
  rest: RestTool | null,
): Entry[] {
  const session = useSession();
  useEditor((s) => s.selected);
  useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  useSyncExternalStore(player?.store.subscribe ?? never, () => player?.state.calm ?? -1);
  if (!player || readOnly) return [];
  const at = here(session, player);
  const acts: Entry[] = ACTS.filter((act) => act.can(at)).map((act) => ({
    label: act.label(at),
    icon: act.icon,
    keys: act.keys,
    onSelect: () => act.run(at),
  }));
  if (!at.tracks.length) return acts;
  if (follower?.can(at, 1))
    acts.push({
      label: "Follow from here",
      icon: WandSparkles,
      keys: "a",
      onSelect: () => follower.run(at, 1),
    });
  if (follower?.can(at, -1))
    acts.push({
      label: "Follow back from here",
      icon: History,
      keys: "shift+a",
      onSelect: () => follower.run(at, -1),
    });
  if (rest)
    acts.push({
      label: "Find the rest",
      icon: ScanSearch,
      keys: "shift+j",
      onSelect: () => void rest.start(),
    });
  return acts;
}

/** What every other track needs, as buttons: following, joining, ending and hiding. */
const OFTEN = ["a", "u", "w", "x"];

export function VideoNext({
  player,
  follower,
  acts,
  onlyMoments,
  finder,
  ...rest
}: {
  player: Player;
  follower: Follower | null;
  acts: Entry[];
  /** The class in hand marks moments, and nothing is drawn for it. */
  onlyMoments: boolean;
} & Pick<ComponentProps<typeof BoardNext>, "board" | "finder" | "onRight" | "onCheck">) {
  const readOnly = useEditor((s) => s.readOnly);
  const chosen = useChosen();
  const [one, more] = chosen;
  const only = one && !more ? one : null;
  const isMoment = only?.kind === "segment";
  const isOpen = usePlayer(player, (s) => s.moment !== null);
  // Attributes may be different in every frame.
  usePlayer(player, (s) => s.calm);
  const attributes = useMemo(() => attributesAtFrame(player), [player]);
  const { objects, isBroken, isSubmitting } = useStore(follower?.store ?? NOTHING);
  const stretch = useStretch(player);
  const following = follower && objects > 0 && <Following follower={follower} />;

  // While objects are followed, people go on with the one that they drew.
  let doing = (isBroken || isSubmitting || !one) && following;
  if (!doing && isOpen) doing = <MomentBar player={player} />;

  // A suggestion is right or not. What else can be done with it is in the menu.
  const often = stretch || following || rest.onRight || isMoment ? [] : OFTEN;
  const shown = often.flatMap((key) => acts.find(({ keys }) => keys === key) ?? []).slice(0, 3);
  return (
    <BoardNext
      {...rest}
      // It finds objects, and no moments.
      finder={onlyMoments && !finder?.isBusy && !finder?.message ? null : finder}
      attributes={attributes}
      doing={doing}
      hint={
        onlyMoments ? "Press I where it starts and O where it ends, or drag in its row" : undefined
      }
      otherwise={onlyMoments && !readOnly && <MomentBar player={player} />}
      note={only && !following && <Where label={only} player={player} />}
      actions={
        !readOnly && (
          <>
            {stretch || following}
            {isMoment && !rest.onRight && <MomentActs player={player} label={only} />}
            {shown.map(({ label, icon, keys, onSelect }) =>
              keys === "a" ? (
                <Tooltip key={keys} content="Keeps it on its object from this frame on" keys={keys}>
                  <Button size="sm" variant="ghost" icon={icon} onClick={onSelect}>
                    {/* In a narrow window the bar needs the room for what is asked. */}
                    <span className="max-[1365px]:sr-only">{label}</span>
                  </Button>
                </Tooltip>
              ) : (
                <IconButton key={keys} icon={icon} label={label} keys={keys} onClick={onSelect} />
              ),
            )}
          </>
        )
      }
      more={acts.filter((act) => !shown.includes(act) && !(stretch && act.keys === "z"))}
    />
  );
}

/** When the selected label is there. */
function Where({ label, player }: { label: Label; player: Playback }) {
  if (label.kind === "segment") {
    const { start_ms, end_ms } = label.data;
    return (
      <span className="flex items-center gap-2">
        {clock(start_ms, 2)} – {clock(end_ms, 2)}
        <MomentText label={label} className="w-36 max-[1365px]:w-24" />
      </span>
    );
  }
  const frames = asTrack(label) && framesOf(label, player);
  if (!frames) return "In every frame";
  return (
    <Exact label="Where it is" shown={`${frames[0]}–${frames[1]}`}>
      <Position label={label} player={player} />
    </Exact>
  );
}

/** Going on from a moment: another end for it, or the next one. */
function MomentActs({ player, label }: { player: Player; label: Moment }) {
  const session = useSession();
  const frames = framesOf(label as Label, player)!;
  return (
    <>
      {player.at >= frames[0] && player.at !== frames[1] && (
        <IconButton
          icon={CircleStop}
          label="It ends here"
          keys="o"
          onClick={() => endMoment(session, player)}
        />
      )}
      <IconButton
        icon={ChevronsRight}
        label="Another one starts here"
        keys="i"
        onClick={() => startMoment(session, player)}
      />
    </>
  );
}

/** On a phone, in the sheet: what is asked about the selected labels, and where they are. */
export function Details({ player }: { player: Player }) {
  const classes = useClasses();
  usePlayer(player, (s) => s.calm);
  const attributes = useMemo(() => attributesAtFrame(player), [player]);
  const chosen = useChosen();
  const [first, more] = chosen;
  const owner = classes.get(first?.class_id ?? "");
  if (!first || !owner || chosen.some((l) => l.class_id !== owner.id)) return null;
  return (
    <Card label="What is selected" className="shrink-0 in-data-[size=peek]:hidden">
      <div className="space-y-3 px-4 py-3">
        <Attributes owner={owner} labels={chosen} store={attributes} />
        {!more && asTrack(first) && <Position label={first} player={player} />}
        {!more && first.kind === "segment" && <MomentDetails label={first} player={player} />}
      </div>
    </Card>
  );
}
