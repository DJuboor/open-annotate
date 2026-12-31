/** The gray values of a scan: which of them are shown, which can be painted, and what is where. */
import { ChevronDown, Contrast } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Input, Kbd, Menu, type MenuEntry } from "@/ui";
import type { Board } from "../canvas/board";
import { useBoardState } from "../canvas/Canvas";
import { useEditor } from "../context";
import { useClassRows } from "../panels/classList";
import { usePlayer } from "../video/context";
import type { Playback } from "../video/player";
import { useViewer } from "./context";
import { spacingOf } from "./planes";
import { numberOf, type Viewer } from "./viewer";

/** The part of a slice that is in view. */
function spread(viewer: Viewer, board: Board, n: number): void {
  const { stage } = board;
  const [x0, y0] = board.toPicture([0, 0]);
  const [x1, y1] = board.toPicture([stage.host.clientWidth, stage.host.clientHeight]);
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
      label: "Swap black and white",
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
}: {
  viewer: Viewer;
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
      label: "Fit to what is in view",
      keys: "shift+0",
      onSelect: () => spread(viewer, board, at()),
    },
    {
      label: "Swap black and white",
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
        <button
          type="button"
          title="Which gray values are shown. Pull with the right mouse button to change them"
          className={cn(
            "pointer-events-auto flex h-8 items-center gap-1.5 whitespace-nowrap rounded-sm px-2 text-small",
            onPicture
              ? "bg-black/55 text-white/90 pointer-coarse:h-10"
              : "text-ink-2 hover:bg-hover hover:text-ink",
          )}
        >
          <Contrast aria-hidden className="size-4 shrink-0" />
          <span className="sr-only">Gray values</span>
          {name ?? <span className="num">{numbers}</span>}
          <ChevronDown aria-hidden className="size-3.5 opacity-60" />
        </button>
      }
      items={items}
    />
  );
}

/** Limits painting to some values, so that a brush that is too large does not matter. */
export function RangeBar({
  viewer,
  board,
  at,
}: {
  viewer: Viewer;
  board: Board;
  at: () => number;
}) {
  const range = useViewer(viewer, (s) => s.range);
  const tool = useBoardState(board, (s) => s.tool);
  const touch = useBoardState(board, (s) => s.touch);
  const readOnly = useEditor((s) => s.readOnly);
  const paints = !readOnly && (tool === "brush" || tool === "grow") && !viewer.header.color;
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
  useShortcuts(
    [
      {
        keys: "u",
        label: "Paint only some values, or all",
        group: "Gray values",
        run: toggle,
      },
    ],
    paints,
  );
  if (!paints) return null;
  const { unit } = viewer.header;
  return (
    <div
      className={cn(
        "pointer-events-auto z-10 flex w-max max-w-full items-center gap-2 rounded-lg bg-raised p-1.5 text-ink text-small shadow-pop [text-shadow:none]",
        !touch && "-translate-x-1/2 absolute bottom-10 left-1/2",
      )}
    >
      <Button
        size="xs"
        variant="ghost"
        aria-pressed={!!range}
        className="aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
        onClick={toggle}
      >
        Only some values
        <span className="pointer-coarse:hidden">
          <Kbd keys="u" />
        </span>
      </Button>
      {range && (
        <span className="num flex items-center gap-1.5 pr-1.5 text-ink-2">
          <Bound
            label="From"
            value={range[0]}
            onChange={(v) => viewer.set({ range: [v, range[1]] })}
          />
          to
          <Bound
            label="To"
            value={range[1]}
            onChange={(v) => viewer.set({ range: [range[0], v] })}
          />
          {unit}
        </span>
      )}
    </div>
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
    <Input
      type="number"
      aria-label={`${label} this value`}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        if (e.target.value !== "" && Number.isFinite(+e.target.value)) onChange(+e.target.value);
      }}
      className="h-7 w-19 px-2 text-small"
    />
  );
}

const ROUND = [1, 2, 5, 10, 20, 50, 100, 200, 500]; // millimeters

/** How long some millimeters are here, and the value under the pointer. */
export function Readout({
  viewer,
  board,
  player,
  children,
}: {
  viewer: Viewer;
  board: Board;
  player: Playback | null;
  /** What people set with a finger, beside the scale. */
  children?: ReactNode;
}) {
  const scale = useBoardState(board, (s) => s.scale);
  const { header } = viewer;
  const text = useRef<HTMLSpanElement>(null);
  const onScreen = scale / spacingOf(header)[0]; // pixels for one millimeter
  const length = ROUND.findLast((mm) => mm * onScreen <= 130) ?? 1;
  useEffect(() => {
    const { host } = board.stage;
    let asked = 0;
    const show = () => {
      asked = 0;
      const n = player ? Math.max(0, player.at) : 0;
      const at = board.pointer;
      const value = at && viewer.valueAt([at[0], at[1], n + 0.5]);
      if (text.current) text.current.textContent = value ?? "";
    };
    const ask = () => {
      asked ||= requestAnimationFrame(show);
    };
    host.addEventListener("pointermove", ask);
    host.addEventListener("pointerleave", ask);
    const stop = viewer.store.subscribe(ask);
    const quit = player?.store.subscribe(ask);
    return () => {
      host.removeEventListener("pointermove", ask);
      host.removeEventListener("pointerleave", ask);
      stop();
      quit?.();
      cancelAnimationFrame(asked);
    };
  }, [board, viewer, player]);
  return (
    // In a narrow place it stays above the hint of the tool.
    <div className="num @max-[620px]:pointer-fine:bottom-11 pointer-events-none absolute inset-x-3 bottom-2.5 flex flex-wrap-reverse items-end justify-between gap-2 text-caption text-white/80 [text-shadow:0_0_3px_#000]">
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
      <span ref={text} translate="no" className="pointer-coarse:hidden" />
    </div>
  );
}

/** Where somebody is, for screens without the bar at the top. */
export function SliceNumber({ player }: { player: Playback }) {
  const frame = usePlayer(player, (s) => s.frame);
  return (
    <span className="num pointer-events-none absolute top-2 left-2.5 text-caption text-white/80 [text-shadow:0_0_3px_#000]">
      {Math.max(0, frame) + 1} of {player.count}
    </span>
  );
}
