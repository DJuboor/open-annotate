/** What comes next in a scan, for the bar below it, and what can be said about what is marked. */
import { type LucideIcon, WandSparkles, X } from "lucide-react";
import { type ComponentProps, type ReactNode, useMemo } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { cn } from "@/lib/cn";
import { Button, IconButton, Tooltip } from "@/ui";
import type { Board } from "../canvas/board";
import { useBoardState } from "../canvas/Canvas";
import { type Form, toMask } from "../canvas/convert";
import { BoardNext } from "../canvas/Next";
import { useClasses, useEditor, useSession } from "../context";
import { useHint } from "../Hint";
import { Attributes, Card, Exact, useChosen } from "../panels";
import { isSuggestion, isTrack, type Keyframe, type Label, type Payloads } from "../types";
import { ACTS as FRAME_ACTS, here, keyOf } from "../video/acts";
import { usePlayer } from "../video/context";
import type { Playback } from "../video/player";
import { attributesAtFrame } from "../video/projection";
import { shapeAt } from "../video/tracks";
import { ACTS, can, run } from "./acts";
import type { Beside, Series } from "./beside";
import { Range } from "./Controls";
import { useViewer } from "./context";
import { stackOf } from "./cut";
import type { Follower } from "./follow";
import { milliliters, sizeOfLabel, sizeOfShape, volumeOf } from "./measures";
import { paintedAfter, paintedBefore } from "./stack";
import type { Viewer } from "./viewer";

interface Parts {
  viewer: Viewer;
  player: Playback;
  follower: Follower;
}
type ForBar = Pick<ComponentProps<typeof BoardNext>, "board" | "onRight" | "onCheck">;

export const FOLLOW = "Follow through slices";

/** Something to do, as a button or in a menu. */
interface Entry {
  label: string;
  icon: LucideIcon;
  keys: string;
  disabled?: boolean;
  onSelect: () => void;
}

/** Everything that can be done here with what is selected. */
export function useActs({ viewer, player, follower }: Parts): Entry[] {
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const readOnly = useEditor((s) => s.readOnly);
  usePlayer(player, (s) => s.calm);
  const { busy } = useStore(follower.store);
  if (readOnly || !selected.size) return [];
  const n = player.at;
  const [id, more] = selected;
  const label = labels.get(id!);
  const acts: Entry[] = ACTS.filter((act) => can(act, session, viewer, n)).map((act) => ({
    label: act.label,
    icon: act.icon,
    keys: act.keys,
    onSelect: () => run(act, session, viewer, n),
  }));
  if (!more && follower.can(label))
    acts.unshift({
      label: FOLLOW,
      icon: WandSparkles,
      keys: "a",
      disabled: busy,
      onSelect: () => void follower.run(label),
    });
  return acts;
}

export function Next({
  viewer,
  player,
  follower,
  beside,
  ...rest
}: ForBar & { beside: Beside | null } & Omit<Parts, "player"> & { player: Playback | null }) {
  const classes = useClasses();
  const [one, more] = useChosen();
  if (!player)
    return (
      <BoardNext
        {...rest}
        keys="alt"
        note={one && !more && sizeOfLabel(one, viewer.header, classes)}
      />
    );
  if (viewer.header.fps) return <LoopNext {...rest} viewer={viewer} player={player} />;
  return <StackNext {...rest} {...{ viewer, player, follower, beside }} />;
}

/** A loop plays, so what is marked in it has keyframes as in a video. */
function LoopNext({ player, viewer, ...rest }: ForBar & { player: Playback; viewer: Viewer }) {
  const session = useSession();
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const n = Math.max(
    0,
    usePlayer(player, (s) => s.calm),
  );
  const attributes = useMemo(() => attributesAtFrame(player), [player]);
  const [one, more] = useChosen();
  const shape = one && !more && isTrack(one.data) && shapeAt(one.data, n);
  const skeleton = classes.get(one?.class_id ?? "")?.skeleton;
  const paints = useBoardState(rest.board, (s) => s.tool === "brush");
  const at = here(session, player);
  const acts = FRAME_ACTS.filter((act) => !readOnly && act.can(at)).map((act) => ({
    label: act.label(at),
    icon: act.icon,
    keys: keyOf(act, player),
    onSelect: () => act.run(at),
  }));
  return (
    <BoardNext
      {...rest}
      attributes={attributes}
      // Beside what plays the loop there is no room for it and a brush.
      note={!paints && shape && sizeOfShape(shape, viewer.header, skeleton)}
      more={acts}
    />
  );
}

function StackNext({
  viewer,
  player,
  follower,
  beside,
  ...rest
}: Parts & ForBar & { beside: Beside | null }) {
  const { board, onRight } = rest;
  const readOnly = useEditor((s) => s.readOnly);
  const acts = useActs({ viewer, player, follower });
  const { busy } = useStore(follower.store);
  const tool = useBoardState(board, (s) => s.tool);
  const attributes = useMemo(() => attributesAtFrame(player), [player]);
  const [one, more] = useChosen();
  const only = one && !more ? one : null;
  const range = <Range board={board} viewer={viewer} beside={beside} at={() => player.at} />;
  const follow = { follower, player, label: onRight ? null : only };
  // A suggestion is right or not. What else can be done with it is in the menu.
  const copy = !onRight && tool !== "brush" && acts.find((act) => act.keys === "y");
  let doing: ReactNode;
  if (!one && busy) doing = <Follow {...follow} />;
  else if (!one && tool === "grow" && !readOnly) doing = <Growing board={board}>{range}</Growing>;
  return (
    <BoardNext
      {...rest}
      attributes={attributes}
      doing={doing}
      note={only && <Where label={only} viewer={viewer} player={player} beside={beside} />}
      paint={
        <>
          {range}
          <Follow {...follow} isBrief />
        </>
      }
      actions={
        !readOnly && (
          <>
            {tool === "grow" && range}
            <Follow {...follow} />
            {copy && (
              <IconButton icon={copy.icon} label={copy.label} keys="y" onClick={copy.onSelect} />
            )}
          </>
        )
      }
      more={acts.filter((act) => act !== copy && (onRight || act.keys !== "a"))}
    />
  );
}

/** Finds the selected thing in the slices around, and says how far that is. */
function Follow({
  follower,
  player,
  label,
  isBrief,
}: {
  follower: Follower;
  player: Playback;
  label: Label | null;
  /** Beside a brush there is less room in a narrow window. */
  isBrief?: boolean;
}) {
  const { busy, at } = useStore(follower.store);
  if (busy)
    return (
      <>
        <span role="status" className="num mx-1 whitespace-nowrap text-ink-2">
          Following, slice {(at ?? player.at) + 1}
        </span>
        <IconButton icon={X} label="Stop" keys="a" onClick={() => follower.cancel()} />
      </>
    );
  if (!label || !follower.can(label)) return null;
  return (
    <Tooltip content="Finds it in the slices around, until it ends" keys="a">
      <Button
        size="sm"
        variant="ghost"
        icon={WandSparkles}
        onClick={() => void follower.run(label)}
      >
        <span className={cn(isBrief && "max-[1365px]:sr-only")}>Follow</span>
      </Button>
    </Tooltip>
  );
}

/** Similar values has no steps, so its bar only has what people set for it. */
function Growing({ board, children }: { board: Board; children: ReactNode }) {
  const hint = useBoardState(board, (s) => s.hint);
  const how = useHint(hint, false, true);
  return (
    <>
      <span className="mr-2 truncate text-ink-2">{how || "Similar values"}</span>
      {children}
    </>
  );
}

interface OfLabel {
  label: Label;
  viewer: Viewer;
  player: Playback;
  beside: Beside | null;
}

/** How large the selected thing is, and where this slice of it comes from. */
function Where(props: OfLabel) {
  const { label, viewer, player } = props;
  const classes = useClasses();
  const n = Math.max(
    0,
    usePlayer(player, (s) => s.calm),
  );
  if (!isTrack(label.data)) return null;
  const made = stackOf(label.data, player.count).get(n)?.computed;
  const how = !shapeAt(label.data, n)
    ? "not here"
    : made === "filled"
      ? "filled in"
      : made === "followed"
        ? "followed"
        : made && !isSuggestion(label)
          ? "by a model"
          : "";
  return (
    <Exact
      label="Size and slices"
      shown={
        <span>
          {sizeOfLabel(label, viewer.header, classes)}
          {how && <span className="ml-1.5 text-ink-3">{how}</span>}
        </span>
      }
    >
      <Measures {...props} />
    </Exact>
  );
}

/** The sizes of a label, and on which slices it is. */
function Measures({ label, viewer, player, beside }: OfLabel) {
  const classes = useClasses();
  const n = Math.max(
    0,
    usePlayer(player, (s) => s.calm),
  );
  if (!isTrack(label.data)) return null;
  const slices = stackOf(label.data, player.count);
  const shape = shapeAt(label.data, n);
  const volume = volumeOf(label, viewer.header);
  const numbers = [...slices.keys()];
  const [first, last] = [Math.min(...numbers) + 1, Math.max(...numbers) + 1];
  const drawn = [...slices.values()].filter((k) => !k.computed).length;
  const [before, after] = [paintedBefore(slices, n), paintedAfter(slices, n)];
  const isBetween = slices.get(n)?.computed === "filled" && before !== null && after !== null;
  return (
    <dl className="num grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-small [&>dd]:text-right [&>dt]:text-ink-2">
      {volume !== null && <Value name="Volume">{milliliters(volume)}</Value>}
      <Value name="This slice">
        {shape
          ? sizeOfShape(shape, viewer.header, classes.get(label.class_id)?.skeleton)
          : "Not here"}
      </Value>
      {isBetween && (
        <Value name="Filled in from">
          {before + 1} and {after + 1}
        </Value>
      )}
      <Value name="Slices">{first === last ? first : `${first} to ${last}`}</Value>
      {volume !== null && first !== last && (
        <Value name="Drawn">
          {drawn} of {slices.size}
        </Value>
      )}
      {shape && <Uptake kind={label.kind} shape={shape} n={n} viewer={viewer} beside={beside} />}
    </dl>
  );
}

const Value = ({ name, children }: { name: string; children: ReactNode }) => (
  <>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </>
);

/** How much of a tracer is in an area on this slice, from every PET of the patient that is open. */
function Uptake({
  kind,
  shape,
  n,
  viewer,
  beside,
}: {
  kind: Label["kind"];
  shape: Keyframe["shape"];
  n: number;
  viewer: Viewer;
  beside: Beside | null;
}) {
  const series = useStore((beside ?? ALONE).store, (s) => s.series);
  const open = [viewer, ...series.slice(1).flatMap((s) => s.viewer ?? [])];
  if (!open.some((pet) => pet.header.suv)) return null;
  const { width, height } = viewer.header;
  const isArea = kind === "mask" || kind === "polygon" || kind === "bbox";
  const mask = isArea && toMask({ kind, data: shape } as Form, width, height);
  if (!mask) return null;
  return open.map((pet, i) => pet.header.suv && <Suv key={i} {...{ mask, n, pet }} />);
}

const ALONE = { store: createStore<{ series: readonly Series[] }>()(() => ({ series: [] })) };

function Suv({ mask, n, pet }: { mask: Payloads["mask"]; n: number; pet: Viewer }) {
  useViewer(pet, (s) => s.arrived);
  const found = pet.valuesIn(mask, n);
  if (!found) return null;
  const suv = (value: number) => (value * pet.header.suv!).toFixed(2);
  return (
    <>
      <Value name="SUV, mean">{suv(found.mean)}</Value>
      <Value name="SUV, highest">{suv(found.highest)}</Value>
    </>
  );
}

/** On a phone, in the sheet: what is asked about the selected labels, and how large they are. */
export function Details(props: Omit<OfLabel, "label">) {
  const { player } = props;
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
        {!more && <Measures label={first} {...props} />}
      </div>
    </Card>
  );
}
