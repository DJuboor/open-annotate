/** The gray values of a scan: which of them are shown, which can be painted, and what is where. */
import { ChevronDown, Contrast } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Field, Input, Kbd, Menu, type MenuEntry, Popover, Tooltip } from "@/ui";
import type { Board } from "../canvas/board";
import { useBoardState } from "../canvas/Canvas";
import { useEditor } from "../context";
import { useClassRows } from "../panels/classList";
import { usePlayer } from "../video/context";
import type { Playback } from "../video/player";
import type { Beside } from "./beside";
import { useViewer } from "./context";
import { spacingOf } from "./planes";
import { numberOf, type Viewer } from "./viewer";

/** The part of a slice that is in view. */
function spread(viewer: Viewer, board: Board, n: number): void {
  const { stage } = board;
  const [x0, y0] = board.toPicture([0, 0]);
  const [x1, y1] = board.toPicture([stage.room.width, stage.room.height]);
  viewer.spread(n, { x0, y0, x1, y1 });
}

/** Whether Shift and a digit are free. They open groups of classes where there are many. */
const useDigits = () => !useClassRows().some((row) => row.group?.keys);

export function WindowKeys({
  viewer,
  board,
  at,
}: {
  viewer: Viewer;
  board: Board;
  at: () => number;
}) {
  const hasDigits = useDigits();
  useShortcuts(
    viewer.presets.slice(0, 9).map(({ name }, i) => ({
      keys: `shift+${i + 1}`,
      label: `Show ${name.toLowerCase()}`,
      group: "Gray values",
      run: () => viewer.pick(i),
    })),
    hasDigits,
  );
  useShortcuts([
    {
      keys: "shift+y",
      label: "The next gray values that have a name",
      group: "Gray values",
      run: () => {
        const now = viewer.presets.findIndex((p) => p.name === viewer.state.window);
        viewer.pick((now + 1) % viewer.presets.length);
      },
    },
    {
      keys: "shift+0",
      label: "Fit the grays to what is in view",
      group: "Gray values",
      run: () => spread(viewer, board, at()),
    },
    {
      keys: "i",
      label: "Invert",
      group: "Gray values",
      run: () => viewer.invert(),
    },
  ]);
  return null;
}

/** Which gray values are shown, with those that people know by name. */
export function WindowMenu({
  viewer,
  board,
  at,
  onPicture,
  of,
  isNamed,
}: {
  viewer: Viewer;
  /** The name of the scan, where there are several. */
  of?: string;
  /** Whether the name stands in front, because nothing else says whose gray values these are. */
  isNamed?: boolean;
  board: Board;
  at: () => number;
  /** It lies on the picture, which is dark. */
  onPicture?: boolean;
}) {
  const name = useViewer(viewer, (s) => s.window);
  const { center, width, inverted } = useViewer(viewer, (s) => s.shades);
  const hasDigits = useDigits();
  if (viewer.header.color) return null;
  const items: MenuEntry[] = [
    ...viewer.presets.map((preset, i) => ({
      label: preset.name,
      checked: preset.name === name,
      keys: hasDigits && i < 9 ? `shift+${i + 1}` : undefined,
      onSelect: () => viewer.pick(i),
    })),
    "line",
    {
      label: "Fit to view",
      keys: "shift+0",
      onSelect: () => spread(viewer, board, at()),
    },
    {
      label: "Invert",
      checked: inverted,
      keys: "i",
      onSelect: () => viewer.invert(),
    },
  ];
  const numbers = `${numberOf(center - width / 2)} to ${numberOf(center + width / 2)}`;
  return (
    <Menu
      align={onPicture ? "start" : "center"}
      trigger={
        <Button
          size="sm"
          variant="ghost"
          data-theme={onPicture && "dark"}
          title="Pull with the right mouse button to change them"
          className={cn("px-2 font-normal", onPicture && "pointer-events-auto bg-black/55")}
        >
          <Contrast aria-hidden />
          <span className="sr-only">Gray values{of && !isNamed && ` of ${of}`}</span>
          {isNamed && <span className="text-ink">{of}</span>}
          {name ?? <span className="num">{numbers}</span>}
          <ChevronDown aria-hidden className="size-3.5! opacity-60" />
        </Button>
      }
      items={items}
    />
  );
}

const ALONE = { store: createStore(() => ({})) };

/** Limits painting to some values, so that a brush that is too large does not matter. */
export function Range({
  board,
  viewer: home,
  beside,
  at,
  onPicture,
}: {
  board: Board;
  viewer: Viewer;
  beside: Beside | null;
  at: () => number;
  onPicture?: boolean;
}) {
  useStore((beside ?? ALONE).store);
  const viewer = beside?.viewer ?? home; // the one that the pointer was on last
  const range = useViewer(viewer, (s) => s.range);
  const [isOpen, setOpen] = useState(false);
  const tool = useBoardState(board, (s) => s.tool);
  const readOnly = useEditor((s) => s.readOnly);
  const { color } = viewer.header;
  const paints = !readOnly && (tool === "brush" || tool === "grow") && !color;
  const toggle = () => {
    if (range) return viewer.set({ range: null });
    // What is selected says best what belongs to it. Without that, what is seen does.
    const [shape] = board.selected;
    const inside = shape?.kind === "mask" ? viewer.valuesIn(shape.data, at()) : null;
    const { center, width } = viewer.state.shades;
    const [low, high] = inside
      ? [inside.mean - 2.5 * inside.sd, inside.mean + 2.5 * inside.sd]
      : [center - width / 4, center + width / 2];
    viewer.set({ range: [Math.round(low), Math.round(high)] });
  };
  const keys = [
    { keys: "u", label: "Paint only some values, or all", group: "Gray values", run: toggle },
  ];
  useShortcuts(keys, paints);
  if (!paints) return null;
  return (
    <Tooltip content="Which values can be painted" keys="u">
      <span>
        <Popover
          side="top"
          className="w-64 space-y-3"
          open={isOpen}
          onOpenChange={(open) => {
            if (open && !range) toggle();
            setOpen(open);
          }}
          trigger={
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={!!range}
              data-theme={onPicture && "dark"}
              className={cn(
                "num px-2 font-normal aria-pressed:bg-accent-soft aria-pressed:text-accent-ink",
                onPicture && "pointer-events-auto bg-black/55",
              )}
            >
              {range ? range.map(numberOf).join(" to ") : "Any value"}
              <ChevronDown aria-hidden className="size-3.5! opacity-60" />
            </Button>
          }
        >
          {range && (
            <div className="grid grid-cols-2 gap-3">
              <Bound
                label="From"
                value={range[0]}
                onChange={(v) => viewer.set({ range: [v, range[1]] })}
              />
              <Bound
                label="To"
                value={range[1]}
                onChange={(v) => viewer.set({ range: [range[0], v] })}
              />
            </div>
          )}
          <Button
            size="sm"
            className="w-full"
            onClick={() => {
              viewer.set({ range: null });
              setOpen(false);
            }}
          >
            Any value
            <Kbd keys="u" className="pointer-coarse:hidden" />
          </Button>
        </Popover>
      </span>
    </Tooltip>
  );
}

function Bound({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <Field label={label}>
      <Input
        type="number"
        size="sm"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value !== "" && Number.isFinite(+e.target.value)) onChange(+e.target.value);
        }}
      />
    </Field>
  );
}

const ROUND = [1, 2, 5, 10, 20, 50, 100, 200, 500]; // millimeters

/** The values under the pointer, in each of these scans. */
export function Values({
  of,
  board,
  player,
}: {
  of: { name?: string; viewer: Viewer }[];
  board: Board;
  player: Playback | null;
}) {
  const text = useRef<HTMLSpanElement>(null);
  const shown = useRef(of);
  shown.current = of;
  const count = of.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: listens again when there is another one
  useEffect(() => {
    const { host } = board.stage;
    let asked = 0;
    const show = () => {
      asked = 0;
      const n = player ? Math.max(0, player.at) : 0;
      const at = board.pointer;
      const lines = shown.current.flatMap(({ name, viewer }) => {
        const value = at && viewer.valueAt([at[0], at[1], n + 0.5]);
        return value ? [name ? `${name}: ${value}` : value] : [];
      });
      if (text.current) text.current.textContent = lines.join("\n");
    };
    const ask = () => {
      asked ||= requestAnimationFrame(show);
    };
    host.addEventListener("pointermove", ask);
    host.addEventListener("pointerleave", ask);
    const stops = shown.current.map(({ viewer }) => viewer.store.subscribe(ask));
    const quit = player?.store.subscribe(ask);
    return () => {
      host.removeEventListener("pointermove", ask);
      host.removeEventListener("pointerleave", ask);
      for (const stop of stops) stop();
      quit?.();
      cancelAnimationFrame(asked);
    };
  }, [board, player, count]);
  return (
    <span
      ref={text}
      translate="no"
      className="num self-start whitespace-pre-line text-right pointer-coarse:hidden"
    />
  );
}

/** How long some millimeters are here, and the values under the pointer. */
export function Readout({
  viewer,
  board,
  player,
  values = [{ viewer }],
  isPane,
  children,
}: {
  viewer: Viewer;
  board: Board;
  player: Playback | null;
  values?: { name?: string; viewer: Viewer }[];
  isPane?: boolean;
  /** What people set with a finger, beside the scale. */
  children?: ReactNode;
}) {
  const scale = useBoardState(board, (s) => s.scale);
  const { header } = viewer;
  const onScreen = scale / spacingOf(header)[0]; // pixels for one millimeter
  const length = ROUND.findLast((mm) => mm * onScreen <= 130) ?? 1;
  return (
    <div
      className={cn(
        "num pointer-events-none absolute inset-x-3 bottom-2.5 flex flex-wrap-reverse items-end justify-between gap-2 text-caption text-white/80 [text-shadow:0_0_3px_#000]",
        // In a narrow place it stays above the hint of the tool.
        !isPane && "@max-[620px]:pointer-fine:bottom-11",
      )}
    >
      {header.spacing ? (
        <span>
          <span className="mb-1 block text-center">
            {length >= 10 ? `${length / 10} cm` : `${length} mm`}
            {header.at_detector && " at the detector"}
          </span>
          <span
            aria-hidden
            style={{ width: length * onScreen }}
            className="block h-1.5 min-w-2 border-white/80 border-x border-b"
          />
        </span>
      ) : (
        <span />
      )}
      {children}
      <Values of={values} board={board} player={player} />
    </div>
  );
}

/** Where somebody is, and how long after the first scan of the patient this one was made. */
export function SliceNumber({ player, days }: { player: Playback; days?: number }) {
  const frame = usePlayer(player, (s) => s.frame);
  return (
    <span className="num pointer-events-none absolute top-2 left-2.5 text-caption text-white/80 [text-shadow:0_0_3px_#000]">
      {Math.max(0, frame) + 1} of {player.count}
      {!!days && <span className="block text-white/60">{plural(days, "day")} after the first</span>}
    </span>
  );
}
