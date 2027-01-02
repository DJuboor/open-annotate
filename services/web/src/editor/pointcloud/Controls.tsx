/** The tools, the bar and every key of the point cloud editor. */
import {
  Box as BoxIcon,
  Copy,
  EyeOff,
  FlipHorizontal2,
  Image as ImageIcon,
  Map as MapIcon,
  Maximize,
  Minus,
  MousePointer2,
  Plus,
  RotateCw,
  Shrink,
  SlidersHorizontal,
  Undo2,
  WandSparkles,
  Waypoints,
  ZoomIn,
} from "lucide-react";
import { useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { useShortcuts } from "@/lib/shortcuts";
import { Checkbox, IconButton, type MenuEntry, Popover, Segmented, Slider, TextButton } from "@/ui";
import { Adjust } from "../canvas/Canvas";
import { SelectedOnPhone } from "../canvas/Thumb";
import { useEditor, useSession } from "../context";
import { Divider, ToolButton } from "../Frame";
import { ClassChips } from "../panels/ClassChips";
import { say } from "../say";
import { ACTS, here } from "../video/acts";
import { ActKeys, PlayKeys } from "../video/PlayKeys";
import type { Follows } from "../video/TrackPanel";
import { type Box, pulled, pushed, quarterTurned, SMALLEST, turnedBy, type Vec } from "./cuboid";
import { type Coloring, coloringsOf } from "./scene";
import type { ToolName, Viewer } from "./viewer";

const STEP = 0.05;

/** Changes the size around the middle. The height grows from the ground. */
function resized(box: Box, by: Vec): Box {
  const [l, w, h] = by;
  const wider = pulled(pulled(box, [1, 1, 1], [l / 2, w / 2, h]), [-1, -1, 0], [-l / 2, -w / 2, 0]);
  return wider.size.some((s) => s <= SMALLEST) ? box : wider;
}

/** Following an object by its points, for the buttons that videos have for a model. */
export function useFollowing(viewer: Viewer): Follows | null {
  const busy = useStore(viewer.store, (s) => s.following !== null);
  if (!viewer.player) return null;
  return {
    busy,
    hint: "Finds its points in the scans after this one, and before it where the track begins",
    can: () => viewer.canFollow,
    run: () => void viewer.followOn(),
  };
}

export function ViewTools({ viewer }: { viewer: Viewer }) {
  const tool = useStore(viewer.store, (s) => s.tool);
  const some = useEditor((s) => s.selected.size > 0);
  const pick = (name: ToolName) => {
    viewer.pickTool(name);
    viewer.host.focus({ preventScroll: true });
  };
  return (
    <>
      <ToolButton
        icon={MousePointer2}
        label="Select and look around"
        keys="v"
        active={tool === "select"}
        onClick={() => pick("select")}
      />
      {viewer.owner && (
        <ToolButton
          icon={BoxIcon}
          label="Box"
          keys="b"
          active={tool === "box"}
          onClick={() => pick("box")}
        />
      )}
      <Divider />
      <ToolButton
        icon={Shrink}
        label="Fit to the points"
        keys="g"
        disabled={!some}
        onClick={() => void viewer.fit()}
      />
      <ToolButton
        icon={FlipHorizontal2}
        label="Swap front and back"
        keys="x"
        disabled={!some}
        onClick={() => viewer.flip()}
      />
      <ToolButton
        icon={RotateCw}
        label="Swap length and width"
        keys="shift+x"
        disabled={!some}
        onClick={() => viewer.adjust(quarterTurned)}
      />
      {viewer.player && (
        <ToolButton
          icon={WandSparkles}
          label="Follow through the scans"
          keys="a"
          disabled={!some}
          onClick={() => void viewer.followOn()}
        />
      )}
    </>
  );
}

const COLORINGS: Record<Coloring, string> = {
  height: "Height",
  intensity: "Intensity",
  color: "Color",
};

const togglePicture = (viewer: Viewer) =>
  viewer.setPicture({ picture: viewer.state.picture === "off" ? "small" : "off" });

/** Shows all scans of a drive at once. Without poses nobody knows where they belong. */
function WholeDrive({ viewer, size }: { viewer: Viewer; size?: "md" }) {
  const whole = useStore(viewer.store, (s) => s.whole);
  const adding = useStore(viewer.store, (s) => s.adding);
  if (!viewer.player || !viewer.scans.poses) return null;
  return (
    <IconButton
      icon={Waypoints}
      label={whole ? "Show one scan" : "Show the whole drive"}
      keys={size ? undefined : "shift+v"}
      size={size}
      pressed={whole}
      disabled={adding}
      onClick={() => void viewer.setWhole(!whole)}
    />
  );
}

export function ViewBar({ viewer }: { viewer: Viewer }) {
  const flat = useStore(viewer.store, (s) => s.flat);
  const picture = useStore(viewer.store, (s) => s.picture);
  return (
    <>
      <IconButton icon={Minus} label="Zoom out" keys="-" onClick={() => viewer.stage.zoom(1.25)} />
      <IconButton icon={Plus} label="Zoom in" keys="+" onClick={() => viewer.stage.zoom(0.8)} />
      <IconButton
        icon={Maximize}
        label="Show the whole scan"
        keys="f"
        onClick={() => viewer.stage.showAll()}
      />
      <IconButton
        icon={MapIcon}
        label="See it from above"
        keys="t"
        pressed={flat}
        onClick={() => viewer.toggleFlat()}
      />
      <WholeDrive viewer={viewer} />
      {viewer.scans.cameras.size > 0 && (
        <IconButton
          icon={ImageIcon}
          label="Show the picture of the camera"
          keys="p"
          pressed={picture !== "off"}
          onClick={() => togglePicture(viewer)}
        />
      )}
      <Popover
        align="center"
        className="w-72 space-y-4"
        trigger={<IconButton icon={SlidersHorizontal} label="How things look" />}
      >
        <Looks viewer={viewer} />
      </Popover>
    </>
  );
}

/** The colors and the size of the points, and which boxes show. */
function Looks({ viewer }: { viewer: Viewer }) {
  const { points, names, peeking, others, whole, hidesMoved } = useStore(viewer.store);
  const { cloud } = viewer;
  const colorings = coloringsOf(cloud);
  const height = points.color === "height";
  const [least, most] = height ? [cloud.min[2], cloud.max[2]] : [0, 1];
  const show = (value: number) =>
    height ? `${(value - viewer.level).toFixed(1)} m` : `${Math.round(value * 100)}%`;
  return (
    <>
      {colorings.length > 1 && (
        <div>
          <p className="mb-1.5 text-caption text-ink-2">Color points by</p>
          <Segmented
            aria-label="Color points by"
            className="flex"
            value={points.color}
            onChange={(color) => viewer.setPoints({ color })}
            options={colorings.map((value) => ({ value, label: COLORINGS[value] }))}
          />
        </div>
      )}
      {points.color !== "color" && (
        <>
          <Adjust
            label={height ? "Darkest at, above the ground" : "Darkest at"}
            value={show(points.low)}
          >
            <Slider
              aria-label="Darkest at"
              min={least}
              max={most}
              step={(most - least) / 200}
              value={points.low}
              onChange={(low) => viewer.setPoints({ low, high: Math.max(low, points.high) })}
            />
          </Adjust>
          <Adjust
            label={height ? "Lightest at, above the ground" : "Lightest at"}
            value={show(points.high)}
          >
            <Slider
              aria-label="Lightest at"
              min={least}
              max={most}
              step={(most - least) / 200}
              value={points.high}
              onChange={(high) => viewer.setPoints({ high, low: Math.min(high, points.low) })}
            />
          </Adjust>
          <TextButton
            className="text-caption"
            onClick={() => viewer.setPoints(viewer.usualRange(points.color))}
          >
            Use the usual range
          </TextButton>
        </>
      )}
      <Adjust label="Size of points" value={`${points.size}`}>
        <Slider
          aria-label="Size of points"
          min={1}
          max={6}
          step={0.5}
          value={points.size}
          onChange={(size) => viewer.setPoints({ size })}
        />
      </Adjust>
      {viewer.player && viewer.scans.poses && !whole && (
        <Adjust label="Scans before and after" value={others ? `${others} each` : "None"}>
          <Slider
            aria-label="Scans before and after"
            min={0}
            max={Math.min(10, viewer.scans.count - 1)}
            step={1}
            value={others}
            onChange={(others) => viewer.setOthers(others)}
          />
        </Adjust>
      )}
      {whole && (
        <Checkbox checked={hidesMoved} onChange={(hides) => viewer.setHidesMoved(hides)}>
          Leave out what moved
        </Checkbox>
      )}
      <Checkbox checked={names} onChange={(names) => viewer.set({ names })}>
        Show the name of every box
      </Checkbox>
      <Checkbox checked={peeking} onChange={(peeking) => viewer.set({ peeking })}>
        Hide all boxes
      </Checkbox>
    </>
  );
}

/** What can be done with the selected track in this scan. */
function useTrackActs({ player, session }: Viewer): MenuEntry[] {
  useEditor((s) => s.selected);
  useEditor((s) => s.labels);
  useSyncExternalStore(player?.store.subscribe ?? never, () => player?.state.calm ?? 0);
  if (!player) return [];
  const at = here(session, player);
  return ACTS.filter((act) => act.can(at)).map((act) => ({
    label: act.label(at),
    icon: act.icon,
    onSelect: () => act.run(at),
  }));
}
const never = () => () => {};

/** What the thumb works with on a phone. */
export function ScanBar({
  viewer,
  onDetails,
  onRight,
}: {
  viewer: Viewer;
  onDetails: () => void;
  onRight?: () => void;
}) {
  const session = useSession();
  const { tool, flat } = useStore(viewer.store);
  const readOnly = useEditor((s) => s.readOnly);
  const canUndo = useEditor((s) => s.canUndo);
  const some = useEditor((s) => s.selected.size > 0);
  const acts = useTrackActs(viewer);
  const duplicate = () => {
    if (viewer.copy()) viewer.paste();
  };
  return (
    <div className="shrink-0">
      <ClassChips />
      <div className="flex h-13 items-center gap-0.5 px-2 [&>*]:shrink-0">
        {some && !readOnly ? (
          <SelectedOnPhone
            onDetails={onDetails}
            onRight={onRight}
            more={[
              { label: "Go to this box", icon: ZoomIn, onSelect: () => viewer.goTo() },
              viewer.player !== null && {
                label: "Fit to the points",
                icon: Shrink,
                onSelect: () => void viewer.fit(),
              },
              {
                label: "Swap front and back",
                icon: FlipHorizontal2,
                onSelect: () => viewer.flip(),
              },
              {
                label: "Swap length and width",
                icon: RotateCw,
                onSelect: () => viewer.adjust(quarterTurned),
              },
              "line",
              ...acts,
              acts.length > 0 && "line",
              { label: "Duplicate", icon: Copy, onSelect: duplicate },
              {
                label: "Hide",
                icon: EyeOff,
                onSelect: () => session.hide(session.state.selected),
              },
            ]}
          >
            {!viewer.player && (
              <IconButton
                icon={Shrink}
                label="Fit to the points"
                size="md"
                onClick={() => void viewer.fit()}
              />
            )}
            {viewer.player && (
              <IconButton
                icon={WandSparkles}
                label="Follow through the scans"
                size="md"
                onClick={() => void viewer.followOn()}
              />
            )}
          </SelectedOnPhone>
        ) : (
          <>
            {!readOnly && (
              <>
                <IconButton
                  icon={Undo2}
                  label="Undo the last change"
                  size="md"
                  disabled={!canUndo}
                  onClick={() => session.undo()}
                />
                <Divider vertical />
                <ToolButton
                  icon={MousePointer2}
                  label="Select and look around"
                  active={tool === "select"}
                  onClick={() => viewer.pickTool("select")}
                />
                {viewer.owner && (
                  <ToolButton
                    icon={BoxIcon}
                    label="Box"
                    active={tool === "box"}
                    onClick={() => viewer.pickTool("box")}
                  />
                )}
              </>
            )}
            <span className="flex-1" />
            <IconButton
              icon={MapIcon}
              label="See it from above"
              size="md"
              pressed={flat}
              onClick={() => viewer.toggleFlat()}
            />
            <WholeDrive viewer={viewer} size="md" />
            <IconButton
              icon={Maximize}
              label="Show the whole scan"
              size="md"
              onClick={() => viewer.stage.showAll()}
            />
            <Popover
              align="end"
              className="w-72 space-y-4"
              trigger={<IconButton icon={SlidersHorizontal} label="How things look" size="md" />}
            >
              <Looks viewer={viewer} />
            </Popover>
          </>
        )}
      </div>
    </div>
  );
}

export function Keys({ viewer }: { viewer: Viewer }) {
  const { player } = viewer;
  // In a drive the arrows go through time and W ends a track, as in a video.
  const alt = player ? "alt+" : "";
  const readOnly = useEditor((s) => s.readOnly);
  const some = useEditor((s) => s.selected.size > 0);
  const size = (by: number) => () =>
    viewer.setPoints({ size: Math.min(6, Math.max(1, viewer.state.points.size + by)) });
  useShortcuts([
    { keys: "t", label: "See it from above", group: "View", run: () => viewer.toggleFlat() },
    { keys: "f", label: "Show the whole scan", group: "View", run: () => viewer.stage.showAll() },
    { keys: "shift+f", label: "Go to the selected box", group: "View", run: () => viewer.goTo() },
    {
      keys: ["+", "="],
      label: "Zoom in",
      group: "View",
      repeat: true,
      run: () => viewer.stage.zoom(0.8),
    },
    {
      keys: "-",
      label: "Zoom out",
      group: "View",
      repeat: true,
      run: () => viewer.stage.zoom(1.25),
    },
    ...(player && viewer.scans.poses
      ? [
          {
            keys: "shift+v",
            label: "Show the whole drive, or one scan",
            group: "View",
            run: () => void viewer.setWhole(!viewer.state.whole),
          },
          {
            keys: "shift+o",
            label: "In the whole drive, show or leave out what moved",
            group: "View",
            run: () => viewer.setHidesMoved(!viewer.state.hidesMoved),
          },
        ]
      : []),
    { keys: "[", label: "Smaller points", group: "View", repeat: true, run: size(-0.5) },
    { keys: "]", label: "Larger points", group: "View", repeat: true, run: size(0.5) },
    {
      keys: "i",
      label: "Color points by something else",
      group: "View",
      run: () => {
        const { cloud, state } = viewer;
        const colorings = coloringsOf(cloud);
        const next = (colorings.indexOf(state.points.color) + 1) % colorings.length;
        viewer.setPoints({ color: colorings[next] });
      },
    },
    ...(viewer.scans.cameras.size
      ? [
          {
            keys: "p",
            label: "Show or hide the picture of the camera",
            group: "View",
            run: () => togglePicture(viewer),
          },
        ]
      : []),
    ...(viewer.scans.cameras.size > 1
      ? [
          {
            keys: "shift+p",
            label: "Look through the next camera",
            group: "View",
            run: () => viewer.nextCamera(),
          },
        ]
      : []),
    {
      keys: "o",
      label: "Hide or show all boxes",
      group: "View",
      run: () => viewer.set({ peeking: !viewer.state.peeking }),
    },
    {
      keys: "tab",
      label: "Go to the next box",
      group: "View",
      repeat: true,
      run: () => viewer.step(1),
    },
    {
      keys: "shift+tab",
      label: "Go to the previous box",
      group: "View",
      repeat: true,
      run: () => viewer.step(-1),
    },
    {
      keys: "mod+a",
      label: "Select all",
      group: "View",
      run: () => viewer.session.select(viewer.own.map((m) => m.id)),
    },
    { keys: "mod+c", label: "Copy", group: "View", run: () => viewer.copy() },
    {
      keys: "escape",
      label: "Cancel, or select nothing",
      group: "View",
      run: () => viewer.escape(),
    },
  ]);

  const change = (
    keys: string,
    label: string,
    step: number,
    run: (box: Box, by: number) => Box,
  ) => ({
    keys: [keys, keys.startsWith("alt+") ? `alt+shift+${keys.slice(4)}` : `shift+${keys}`],
    label,
    group: "Selected box",
    repeat: true,
    run: (e: KeyboardEvent) =>
      viewer.adjust((box) => run(box, e.shiftKey ? step * 10 : step), `key:${keys}`),
  });
  const push = (keys: string, label: string, by: Vec) =>
    change(keys, label, STEP, (box, step) => pushed(box, by.map((v) => v * step) as never));
  const grow = (keys: string, label: string, by: Vec) =>
    change(keys, label, STEP, (box, step) => resized(box, by.map((v) => v * step) as never));
  useShortcuts(
    [
      { keys: "v", label: "Select", group: "Tools", run: () => viewer.pickTool("select") },
      { keys: "b", label: "Box", group: "Tools", run: () => viewer.pickTool("box") },
      {
        keys: ["delete", "backspace"],
        label: "Delete",
        group: "Editing",
        run: () => {
          const long = viewer.isLong;
          viewer.delete();
          if (long) say(viewer.session, "Deleted in all scans", { undo: true });
        },
      },
      {
        keys: "mod+v",
        label: "Paste at the pointer, also in the next task",
        group: "Editing",
        run: () => viewer.paste(),
      },
      {
        keys: "mod+d",
        label: "Duplicate",
        group: "Editing",
        run: () => {
          if (viewer.copy()) viewer.paste();
        },
      },
    ],
    !readOnly,
  );
  // Without a box these stay in the list of keys, but others can use them, such as Q for questions.
  useShortcuts(
    [
      ...(player
        ? [
            {
              keys: "a",
              label: "Follow through the scans",
              group: "Tracks",
              run: () => void viewer.followOn(),
            },
          ]
        : []),
      {
        keys: "g",
        label: "Fit to the points",
        group: "Selected box",
        run: () => void viewer.fit(),
      },
      { keys: "x", label: "Swap front and back", group: "Selected box", run: () => viewer.flip() },
      {
        keys: "shift+x",
        label: "Swap length and width",
        group: "Selected box",
        run: () => viewer.adjust(quarterTurned),
      },
      change("q", "Turn left by 1°, with Shift by 10°", 1, (box, by) => turnedBy(box, 2, by)),
      change("e", "Turn right by 1°, with Shift by 10°", 1, (box, by) => turnedBy(box, 2, -by)),
      push(`${alt}arrowup`, "Forward by 5 cm, with Shift by 50 cm", [1, 0, 0]),
      push(`${alt}arrowdown`, "Back", [-1, 0, 0]),
      push(`${alt}arrowleft`, "To its left", [0, 1, 0]),
      push(`${alt}arrowright`, "To its right", [0, -1, 0]),
      push(`${alt}w`, "Up", [0, 0, 1]),
      push(`${alt}s`, "Down", [0, 0, -1]),
      ...(player
        ? []
        : [
            grow("alt+arrowup", "Longer by 5 cm, with Shift by 50 cm", [1, 0, 0]),
            grow("alt+arrowdown", "Shorter", [-1, 0, 0]),
            grow("alt+arrowright", "Wider", [0, 1, 0]),
            grow("alt+arrowleft", "Narrower", [0, -1, 0]),
            grow("alt+w", "Taller", [0, 0, 1]),
            grow("alt+s", "Lower", [0, 0, -1]),
          ]),
    ].map((shortcut) => ({ ...shortcut, when: () => some })),
    !readOnly,
  );
  if (!player) return null;
  return (
    <>
      <PlayKeys player={player} />
      <ActKeys player={player} />
    </>
  );
}
