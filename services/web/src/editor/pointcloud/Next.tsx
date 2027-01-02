/** What comes next in a scan, for the bar below it, and what can be done with the selected boxes. */
import {
  Copy,
  EyeOff,
  FlipHorizontal2,
  type LucideIcon,
  Merge,
  RotateCw,
  Shrink,
  WandSparkles,
  X,
  ZoomIn,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { Button, IconButton, type MenuEntry, Spinner, Tooltip } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { Attributes, Card, Exact, type Finder, Selected, useChosen } from "../panels";
import type { Label } from "../types";
import { ACTS, asTrack, here, keyOf } from "../video/acts";
import { useStretch } from "../video/StretchBar";
import { Position } from "../video/TrackPanel";
import { WorkBar } from "../WorkBar";
import { attributesOfDrive } from "./attributes";
import type { Cloud } from "./cloud";
import { quarterTurned } from "./cuboid";
import { Measures } from "./Measures";
import type { ScanPlayer } from "./playing";
import type { Viewer } from "./viewer";

const ROW = 44; // pixels of the row that the bar stands in
const never = () => () => {};

/** Renders again in another scan, but not for each one while they play. */
export function useCalm({ player, store }: Viewer): void {
  useSyncExternalStore(player?.store.subscribe ?? never, () => player?.state.calm ?? 0);
  useStore(store, (s) => s.whole);
}

/** Something to do, as a button or in a menu. */
interface Act {
  label: string;
  icon: LucideIcon;
  keys?: string;
  onSelect: () => void;
}

interface Acts {
  /** Finds the selected object in the scans after this one, where that is possible. */
  follow: Act | null;
  /** Makes one track of several. */
  join: Act | null;
  /** What people do now and then. */
  rest: MenuEntry[];
}

/** What can be done with the selected boxes in this scan. */
export function useActs(viewer: Viewer): Acts {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  useEditor((s) => s.selected);
  useEditor((s) => s.labels);
  useCalm(viewer);
  const { player } = viewer;
  const goTo = { label: "Go to it", icon: ZoomIn, keys: "shift+f", onSelect: () => viewer.goTo() };
  if (readOnly) return { follow: null, join: null, rest: [goTo] };
  const at = player && here(session, player);
  const acts = ACTS.filter((act) => at && act.can(at)).map((act) => ({
    label: act.label(at!),
    icon: act.icon,
    keys: keyOf(act, player!),
    onSelect: () => act.run(at!),
  }));
  return {
    follow: viewer.canFollow
      ? { label: "Follow", icon: WandSparkles, onSelect: () => void viewer.followOn() }
      : null,
    join: acts.find((act) => act.icon === Merge) ?? null,
    rest: [
      ...acts.filter((act) => act.icon !== Merge),
      "line",
      {
        label: "Swap length and width",
        icon: RotateCw,
        keys: "shift+x",
        onSelect: () => viewer.adjust(quarterTurned),
      },
      goTo,
      {
        label: "Duplicate",
        icon: Copy,
        keys: "mod+d",
        onSelect: () => {
          if (viewer.copy()) viewer.paste();
        },
      },
      { label: "Hide", icon: EyeOff, onSelect: () => session.hide(session.state.selected) },
    ],
  };
}

/** Attributes may be different in every scan of a drive. */
function useAttributes(viewer: Viewer) {
  const { player } = viewer;
  return useMemo(() => (player ? attributesOfDrive(viewer, player) : undefined), [viewer, player]);
}

export function ScanNext({
  viewer,
  finder,
  onRight,
  onCheck,
}: {
  viewer: Viewer;
  finder: Finder | null;
  onRight?: () => void;
  onCheck?: () => void;
}) {
  const { player } = viewer;
  const readOnly = useEditor((s) => s.readOnly);
  const hint = useStore(viewer.store, (s) => s.hint);
  const drawing = useStore(viewer.store, (s) => s.drawing);
  const following = useStore(viewer.store, (s) => s.following);
  const adding = useStore(viewer.store, (s) => s.adding);
  const attributes = useAttributes(viewer);
  const [one, more] = useChosen();
  const { follow, join, rest } = useActs(viewer);
  const stop = (label: string) => (
    <IconButton icon={X} label={label} keys="escape" onClick={() => viewer.escape()} />
  );
  let doing: ReactNode;
  if (drawing)
    doing = (
      <>
        <span className="mr-2 text-ink-2">{hint}</span>
        {stop("Cancel")}
      </>
    );
  else if (following !== null)
    doing = (
      <>
        <Spinner />
        <span role="status" className="num mx-2 text-ink-2">
          Following, scan {following}
        </span>
        {stop("Stop")}
      </>
    );
  else if (adding)
    doing = (
      <>
        <Spinner />
        <span role="status" className="mx-2 text-ink-2">
          Loading the drive
        </span>
      </>
    );
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = place.current!;
    const observer = new ResizeObserver(() =>
      viewer.set({ covered: Math.max(0, bar.offsetHeight - ROW) }),
    );
    observer.observe(bar);
    return () => observer.disconnect();
  }, [viewer]);
  return (
    <div ref={place} className="flex min-w-0">
      <WorkBar
        doing={doing}
        finder={finder}
        onCheck={onCheck}
        hint={hint}
        selected={
          <Selected
            attributes={attributes}
            note={one && !more && <Size viewer={viewer} label={one} />}
            actions={
              !readOnly && (
                <>
                  {player && <Along player={player} follow={follow} />}
                  {join && <IconButton {...join} onClick={join.onSelect} />}
                  <IconButton
                    icon={Shrink}
                    label="Fit to the points"
                    keys="g"
                    onClick={() => void viewer.fit()}
                  />
                  <IconButton
                    icon={FlipHorizontal2}
                    label="Swap front and back"
                    keys="x"
                    onClick={() => viewer.flip()}
                  />
                </>
              )
            }
            more={rest}
            onRight={onRight}
            onDelete={() => viewer.delete()}
          />
        }
      />
    </div>
  );
}

/** How a box goes on through the scans: what moves those around this one, or the following. */
function Along({ player, follow }: { player: ScanPlayer<Cloud>; follow: Act | null }) {
  const stretch = useStretch(player);
  if (stretch || !follow) return stretch;
  return (
    <Tooltip content="Finds it in the other scans" keys="a">
      <Button size="sm" variant="ghost" icon={WandSparkles} onClick={follow.onSelect}>
        {follow.label}
      </Button>
    </Tooltip>
  );
}

/** How large the selected box is, and behind that every number of it. */
function Size({ viewer, label }: { viewer: Viewer; label: Label }) {
  const { player } = viewer;
  const box = viewer.boxOf(label);
  const where = player && asTrack(label) && <Position label={label} player={player} />;
  if (!box)
    return (
      where && (
        <Exact label="Where it is" shown="Not here">
          {where}
        </Exact>
      )
    );
  return (
    <Exact
      label="Size and position"
      shown={
        <>
          {box.size.map((s) => s.toFixed(1)).join(" × ")} m
          {!viewer.pointsIn(label) && <span className="text-bad">no points</span>}
        </>
      }
    >
      <Measures viewer={viewer} label={label} />
      {where}
    </Exact>
  );
}

/** On a phone, in the sheet: what is asked about the selected boxes, and their numbers. */
export function Details({ viewer }: { viewer: Viewer }) {
  useCalm(viewer);
  const { player } = viewer;
  const classes = useClasses();
  const attributes = useAttributes(viewer);
  const chosen = useChosen();
  const [first, more] = chosen;
  const owner = classes.get(first?.class_id ?? "");
  if (!first || !owner) return null;
  return (
    <Card label="What is selected" className="shrink-0 in-data-[size=peek]:hidden">
      <div className="space-y-3 px-4 py-3">
        {chosen.every((l) => l.class_id === owner.id) && (
          <Attributes owner={owner} labels={chosen} store={attributes} />
        )}
        {!more && <Measures viewer={viewer} label={first} />}
        {!more && player && asTrack(first) && <Position label={first} player={player} />}
      </div>
    </Card>
  );
}
