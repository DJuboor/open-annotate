/** The tools, the looks and every key of the point cloud editor, and its bar on a phone. */
import {
  Box as BoxIcon,
  FlipHorizontal2,
  Maximize,
  MousePointer2,
  Shrink,
  SlidersHorizontal,
  Undo2,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useStore } from "zustand";
import { useShortcuts } from "@/lib/shortcuts";
import { Checkbox, IconButton, Popover, Segmented, Slider, TextButton } from "@/ui";
import { Adjust, Key } from "../canvas/Canvas";
import { SelectedOnPhone } from "../canvas/Thumb";
import { useEditor, useSession } from "../context";
import { Divider, ToolButton } from "../Frame";
import { ClassChips } from "../panels/ClassChips";
import { ActKeys, PlayKeys } from "../video/PlayKeys";
import { Corner } from "../WorkBar";
import { type Box, pulled, pushed, quarterTurned, SMALLEST, turnedBy, type Vec } from "./cuboid";
import { useActs } from "./Next";
import { type Coloring, coloringsOf } from "./scene";
import type { ToolName, Viewer } from "./viewer";

const STEP = 0.05;

/** Changes the size around the middle. The height grows from the ground. */
function resized(box: Box, by: Vec): Box {
  const [l, w, h] = by;
  const wider = pulled(pulled(box, [1, 1, 1], [l / 2, w / 2, h]), [-1, -1, 0], [-l / 2, -w / 2, 0]);
  return wider.size.some((s) => s <= SMALLEST) ? box : wider;
}

/** The modes, and below them what models can do. */
export function ViewTools({ viewer, children }: { viewer: Viewer; children?: ReactNode }) {
  const tool = useStore(viewer.store, (s) => s.tool);
  const pick = (name: ToolName) => {
    viewer.pickTool(name);
    viewer.host.focus({ preventScroll: true });
  };
  return (
    <>
      <ToolButton
        icon={MousePointer2}
        label="Select"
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
      {children}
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

/** At the right end of the row below the scan: zoom, and how the scan looks. */
export function ScanCorner({ viewer }: { viewer: Viewer }) {
  const { stage } = viewer;
  return (
    <Corner
      whole="Show the whole scan"
      zoom={{
        all: () => stage.showAll(),
        in: () => stage.zoom(0.8),
        out: () => stage.zoom(1.25),
      }}
    >
      <Looks viewer={viewer} />
    </Corner>
  );
}

/** A choice between a few ways to look, with the key that goes from one to the next. */
function Ways<T extends string>({
  label,
  keys,
  ...rest
}: { label: string; keys: string } & Pick<
  ComponentProps<typeof Segmented<T>>,
  "value" | "onChange" | "options"
>) {
  return (
    <div>
      <p className="mb-1.5 flex items-center justify-between text-caption text-ink-2">
        {label}
        <Key keys={keys} />
      </p>
      <Segmented aria-label={label} className="flex" {...rest} />
    </div>
  );
}

/** From where people look, the colors and the size of the points, and which boxes show. */
function Looks({ viewer }: { viewer: Viewer }) {
  const { flat, points, names, peeking, others, whole, adding, hidesMoved, picture } = useStore(
    viewer.store,
  );
  const { cloud, scans } = viewer;
  const colorings = coloringsOf(cloud);
  const height = points.color === "height";
  const [least, most] = height ? [cloud.min[2], cloud.max[2]] : [0, 1];
  const show = (value: number) =>
    height ? `${(value - viewer.level).toFixed(1)} m` : `${Math.round(value * 100)}%`;
  return (
    <>
      <Ways
        label="View"
        keys="t"
        value={flat ? "above" : "space"}
        onChange={(view) => view === (flat ? "space" : "above") && viewer.toggleFlat()}
        options={[
          { value: "space", label: "3D" },
          { value: "above", label: "From above" },
        ]}
      />
      {/* Without poses nobody knows where the scans of a drive belong. */}
      {viewer.player && scans.poses && (
        <Ways
          label="Scans"
          keys="shift+v"
          value={whole || adding ? "all" : "one"}
          onChange={(value) => void viewer.setWhole(value === "all")}
          options={[
            { value: "one", label: "One" },
            { value: "all", label: "Whole drive" },
          ]}
        />
      )}
      {colorings.length > 1 && (
        <Ways
          label="Color"
          keys="i"
          value={points.color}
          onChange={(color) => viewer.setPoints({ color })}
          options={colorings.map((value) => ({ value, label: COLORINGS[value] }))}
        />
      )}
      {points.color !== "color" && (
        <>
          <Adjust label="Darkest" value={show(points.low)}>
            <Slider
              aria-label="Darkest"
              min={least}
              max={most}
              step={(most - least) / 200}
              value={points.low}
              onChange={(low) => viewer.setPoints({ low, high: Math.max(low, points.high) })}
            />
          </Adjust>
          <Adjust label="Lightest" value={show(points.high)}>
            <Slider
              aria-label="Lightest"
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
            Usual range
          </TextButton>
        </>
      )}
      <Adjust label="Point size" value={`${points.size}`}>
        <Slider
          aria-label="Point size"
          min={1}
          max={6}
          step={0.5}
          value={points.size}
          onChange={(size) => viewer.setPoints({ size })}
        />
      </Adjust>
      {viewer.player && scans.poses && !whole && (
        <Adjust label="Scans around" value={others ? `${others} each side` : "None"}>
          <Slider
            aria-label="Scans around"
            min={0}
            max={Math.min(10, scans.count - 1)}
            step={1}
            value={others}
            onChange={(others) => viewer.setOthers(others)}
          />
        </Adjust>
      )}
      <div className="space-y-2.5">
        {scans.cameras.size > 0 && (
          <Checkbox checked={picture !== "off"} onChange={() => togglePicture(viewer)}>
            Camera <Key keys="p" />
          </Checkbox>
        )}
        {whole && (
          <Checkbox checked={hidesMoved} onChange={(hides) => viewer.setHidesMoved(hides)}>
            Hide what moved <Key keys="shift+o" />
          </Checkbox>
        )}
        <Checkbox checked={names} onChange={(names) => viewer.set({ names })}>
          Names
        </Checkbox>
        <Checkbox checked={peeking} onChange={(peeking) => viewer.set({ peeking })}>
          Hide boxes <Key keys="o" />
        </Checkbox>
      </div>
    </>
  );
}

/** What the thumb works with on a phone. */
export function ScanBar({
  viewer,
  onDetails,
  onRight,
  children,
}: {
  viewer: Viewer;
  onDetails: () => void;
  onRight?: () => void;
  children?: ReactNode;
}) {
  const session = useSession();
  const tool = useStore(viewer.store, (s) => s.tool);
  const readOnly = useEditor((s) => s.readOnly);
  const canUndo = useEditor((s) => s.canUndo);
  const some = useEditor((s) => s.selected.size > 0);
  const { follow, rest } = useActs(viewer);
  const fit = { label: "Fit to the points", icon: Shrink, onSelect: () => void viewer.fit() };
  const often = follow ?? fit;
  return (
    <div className="shrink-0">
      <ClassChips />
      <div className="flex h-13 items-center gap-0.5 px-2 [&>*]:shrink-0">
        {some && !readOnly ? (
          <SelectedOnPhone
            onDetails={onDetails}
            onRight={onRight}
            more={[
              often !== fit && fit,
              {
                label: "Swap front and back",
                icon: FlipHorizontal2,
                onSelect: () => viewer.flip(),
              },
              ...rest,
            ]}
          >
            <IconButton icon={often.icon} label={often.label} size="md" onClick={often.onSelect} />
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
                  label="Select"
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
                {children}
              </>
            )}
            <span className="flex-1" />
            <IconButton
              icon={Maximize}
              label="Show the whole scan"
              size="md"
              onClick={() => viewer.stage.showAll()}
            />
            <Popover
              align="end"
              className="max-h-[60dvh] w-72 space-y-4 overflow-y-auto"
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
        run: () => viewer.delete(),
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
