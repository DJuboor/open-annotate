/** What the panel says about something that is marked in a scan, and what can be done with it. */
import { Ellipsis, LoaderCircle, WandSparkles } from "lucide-react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Menu, type MenuEntry, Tooltip } from "@/ui";
import { type Form, toMask } from "../canvas/convert";
import { useClasses, useEditor, useSession } from "../context";
import { isTrack, type Keyframe, type Label, type Payloads } from "../types";
import { usePlayer } from "../video/context";
import type { Playback } from "../video/player";
import { shapeAt } from "../video/tracks";
import { ACTS, can, run, toPainted } from "./acts";
import type { Beside, Series } from "./beside";
import { useViewer } from "./context";
import { stackOf } from "./cut";
import type { Follower } from "./follow";
import { milliliters, sizeOfShape, volumeOf } from "./measures";
import { isFilled, paintedAfter, paintedBefore } from "./stack";
import type { Viewer } from "./viewer";

interface Parts {
  viewer: Viewer;
  player: Playback;
  follower: Follower;
}

export const FOLLOW = "Follow through the slices";

export function Details({
  label,
  viewer,
  player,
  follower,
  beside,
}: Parts & { label: Label; beside: Beside | null }) {
  const classes = useClasses();
  const frame = Math.max(
    0,
    usePlayer(player, (s) => s.calm),
  );
  if (!isTrack(label.data)) return null;
  const slices = stackOf(label.data, player.count);
  const shape = shapeAt(label.data, frame);
  const volume = volumeOf(label, viewer.header);
  const drawn = [...slices.values()].filter((k) => !k.computed).length;
  const isOfModel = [...slices.values()].some((k) => k.computed === "model");
  const numbers = [...slices.keys()];
  const [first, last] = [Math.min(...numbers) + 1, Math.max(...numbers) + 1];
  const made = slices.get(frame)?.computed;
  const [before, after] = [paintedBefore(slices, frame), paintedAfter(slices, frame)];
  const here = !shape
    ? "Not on this slice"
    : made === "filled" && before !== null && after !== null
      ? `Filled in between slices ${before + 1} and ${after + 1}`
      : made === "model"
        ? "A model made this slice. Correct it if it is wrong"
        : made
          ? "Followed here from what was drawn. Correct it if it is wrong"
          : isFilled(label.data)
            ? "Drawn on this slice"
            : "";
  return (
    <>
      <div className="num space-y-0.5 text-caption text-ink-3">
        <p>
          {volume !== null && <span className="text-ink-2">{milliliters(volume)}</span>}
          {volume !== null && shape && " in all, "}
          {shape &&
            `${sizeOfShape(shape, viewer.header, classes.get(label.class_id)?.skeleton)} here`}
        </p>
        <p>
          {first === last ? `Slice ${first}` : `Slices ${first} to ${last}`}
          {isFilled(label.data) &&
            first !== last &&
            (isOfModel
              ? `, made by a model${drawn ? ` and drawn on ${drawn} of ${slices.size}` : ""}`
              : `, drawn on ${drawn} of ${slices.size}`)}
        </p>
        {shape && (
          <Uptake kind={label.kind} shape={shape} n={frame} viewer={viewer} beside={beside} />
        )}
        {here && <p className="text-ink-2">{here}</p>}
      </div>
      <Acts viewer={viewer} player={player} follower={follower} />
    </>
  );
}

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
  const others = useStore((beside ?? NONE).store, (s) => s.series);
  const open = [viewer, ...others.slice(1).flatMap((s) => s.viewer ?? [])];
  if (!open.some((pet) => pet.header.suv)) return null;
  const { width, height } = viewer.header;
  const isArea = kind === "mask" || kind === "polygon" || kind === "bbox";
  const mask = isArea && toMask({ kind, data: shape } as Form, width, height);
  if (!mask) return null;
  return open.map((pet, i) => pet.header.suv && <Suv key={i} {...{ mask, n, pet }} />);
}
const NONE = { store: createStore<{ series: readonly Series[] }>()(() => ({ series: [] })) };

function Suv({ mask, n, pet }: { mask: Payloads["mask"]; n: number; pet: Viewer }) {
  useViewer(pet, (s) => s.arrived);
  const found = pet.valuesIn(mask, n);
  if (!found) return null;
  const suv = (value: number) => (value * pet.header.suv!).toFixed(2);
  return (
    <p>
      SUV {suv(found.mean)} on average, {suv(found.highest)} at most here
    </p>
  );
}

/** Everything that can be done here, for a menu. */
export function useActs({ viewer, player, follower }: Parts): MenuEntry[] {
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
  return [
    !more &&
      follower.can(label) && {
        label: FOLLOW,
        icon: WandSparkles,
        keys: "a",
        disabled: busy,
        onSelect: () => void follower.run(label),
      },
    ...ACTS.filter((act) => can(act, session, viewer, n)).map((act) => ({
      label: act.label,
      icon: act.icon,
      keys: act.keys,
      onSelect: () => run(act, session, viewer, n),
    })),
  ];
}

export function Acts(parts: Parts) {
  const session = useSession();
  const { busy, at } = useStore(parts.follower.store);
  const acts = useActs(parts);
  const [id, more] = useEditor((s) => s.selected);
  const label = id && !more ? session.state.labels.get(id) : undefined;
  const readOnly = useEditor((s) => s.readOnly);
  if (readOnly) return null;
  const others = acts.filter(
    (act) => act && typeof act === "object" && "label" in act && act.label !== FOLLOW,
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {parts.follower.can(label) && (
        <Tooltip content="Finds the same thing in the slices around, until it ends" keys="a">
          <Button
            size="xs"
            icon={busy ? LoaderCircle : WandSparkles}
            onClick={() => (busy ? parts.follower.cancel() : void parts.follower.run(label))}
          >
            {busy ? (
              <span className="num">Stop, at slice {(at ?? parts.player.at) + 1}</span>
            ) : (
              FOLLOW
            )}
          </Button>
        </Tooltip>
      )}
      {others.length > 0 && (
        <Menu
          trigger={
            <IconButton icon={Ellipsis} label="More to do with it" size="xs" variant="secondary" />
          }
          items={others}
        />
      )}
    </div>
  );
}

/** The keys of a stack of slices. They win over those of the canvas. */
export function SliceKeys({
  viewer,
  player,
  follower,
  onLarge,
  nudge,
}: Parts & {
  /** Left out where the key does something else. */
  onLarge: (() => void) | null;
  nudge: (dx: number, dy: number) => void;
}) {
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const go = (keys: string | string[], label: string, by: number) => ({
    keys,
    label,
    group: "Slices",
    repeat: true,
    run: () => player.step(by * viewer.down),
  });
  const move = (keys: string, dx: number, dy: number, label?: string) => ({
    keys: [`alt+${keys}`, `alt+shift+${keys}`],
    label,
    group: "Editing",
    repeat: true,
    run: (e: KeyboardEvent) => nudge(dx * (e.shiftKey ? 10 : 1), dy * (e.shiftKey ? 10 : 1)),
  });
  useShortcuts([
    go(["arrowdown", "arrowright"], "Next slice down", 1),
    go(["arrowup", "arrowleft"], "Next slice up", -1),
    go(["shift+arrowdown", "shift+arrowright", "pagedown"], "10 slices down", 10),
    go(["shift+arrowup", "shift+arrowleft", "pageup"], "10 slices up", -10),
    {
      keys: "home",
      label: "To the top",
      group: "Slices",
      run: () => player.goto(viewer.down > 0 ? 0 : player.count - 1),
    },
    {
      keys: "end",
      label: "To the bottom",
      group: "Slices",
      run: () => player.goto(viewer.down > 0 ? player.count - 1 : 0),
    },
    {
      keys: ".",
      label: "Down to the next slice that somebody drew on",
      group: "Slices",
      repeat: true,
      run: () => toPainted(session, player, viewer.down),
    },
    {
      keys: ",",
      label: "Up to the next one",
      group: "Slices",
      repeat: true,
      run: () => toPainted(session, player, viewer.down > 0 ? -1 : 1),
    },
    ...(onLarge
      ? [{ keys: "z", label: "Make another plane large, and back", group: "View", run: onLarge }]
      : []),
  ]);
  useShortcuts(
    [
      {
        keys: "a",
        label: FOLLOW,
        group: "Slices",
        run: () => {
          const [id] = session.state.selected;
          const label = session.state.labels.get(id ?? "");
          if (follower.store.getState().busy) follower.cancel();
          else if (follower.can(label)) void follower.run(label);
        },
      },
      ...ACTS.map((act) => ({
        keys: act.keys,
        label: act.label,
        group: "Slices",
        run: () => run(act, session, viewer, player.at),
      })),
      move("arrowleft", -1, 0, "Move by a pixel, with Shift by ten"),
      move("arrowright", 1, 0),
      move("arrowup", 0, -1),
      move("arrowdown", 0, 1),
    ],
    !readOnly,
  );
  return null;
}

/** On how many slices something is, for the list. */
export const slicesText = (label: Label, count: number): string =>
  isTrack(label.data) ? plural(stackOf(label.data, count).size, "slice") : "";
