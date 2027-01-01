/** The canvas in an editor: its toolbar, its keys, zoom, and what to do next. */
import {
  Brush,
  Contrast,
  Eraser,
  Hand,
  type LucideIcon,
  Magnet,
  Maximize,
  Minus,
  MousePointer2,
  PenTool,
  PersonStanding,
  Plus,
  SlidersHorizontal,
  Spline,
  Square,
  SquareDashedMousePointer,
  Table2,
} from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { type Shortcut, useShortcuts } from "@/lib/shortcuts";
import { Checkbox, ContextMenu, IconButton, Popover, Slider } from "@/ui";
import { useEditor, useSession } from "../context";
import { Divider, ToolButton } from "../Frame";
import { Hint } from "../Hint";
import { Board, type BoardOptions, type BoardState, type Projection, type ToolName } from "./board";
import type { Point } from "./geometry";
import { useLabelMenu } from "./ShapeActions";

/** Part of the board's state: `const tool = useBoardState(board, (s) => s.tool)`. */
export const useBoardState = <T,>(board: Board, select: (state: BoardState) => T): T =>
  useStore(board.store, select);

/**
 * Makes the board and the element it lives in. Render the element where the picture belongs:
 *
 *     const { board, view } = useBoard();
 *     useEffect(() => board?.stage.setPicture(image, width, height), [...]);
 *     return <EditorFrame tools={board && <BoardTools board={board} />}>{view}</EditorFrame>;
 */
export function useBoard(
  projection?: Projection,
  options?: BoardOptions,
): { board: Board | null; view: ReactNode } {
  const session = useSession();
  const host = useRef<HTMLDivElement>(null);
  const [board, setBoard] = useState<Board | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new projection is handed over below, and options stay
  useEffect(() => {
    const board = new Board(session, host.current!, projection, options);
    setBoard(board);
    if (import.meta.env.DEV) Object.assign(window, { board });
    return () => board.destroy();
  }, [session]);
  useEffect(() => {
    if (projection) board?.setProjection(projection);
  }, [board, projection]);
  return {
    board,
    view: (
      <>
        <WithMenu board={board}>
          <div
            ref={host}
            tabIndex={-1}
            role="application"
            aria-label="Picture with labels. The list of labels on the right works with the keyboard."
            // Before the tools see it, because what they open may take the keyboard.
            onPointerDownCapture={(e) => e.currentTarget.focus({ preventScroll: true })}
            className="absolute inset-0 touch-none select-none overflow-hidden bg-stage outline-none"
          />
        </WithMenu>
        {board && <Keys board={board} />}
        {board && <BoardHint board={board} />}
      </>
    ),
  };
}

/** What can be done with the labels under the pointer, on a right click. */
function WithMenu({ board, children }: { board: Board | null; children: ReactElement }) {
  // A finger that rests is placing a point. It has the bar at the lower edge instead of a menu.
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    if (!board) return;
    setTouch(board.state.touch);
    return board.store.subscribe((s) => setTouch(s.touch));
  }, [board]);
  return (
    <ContextMenu items={useLabelMenu(board)} disabled={touch}>
      {children}
    </ContextMenu>
  );
}

function BoardHint({ board }: { board: Board }) {
  const text = useBoardState(board, (s) => s.hint);
  const busy = useBoardState(board, (s) => s.busy);
  const touch = useBoardState(board, (s) => s.touch);
  // Here it names the point that is next, and does not explain how the tool works.
  const isNext = useBoardState(board, (s) => s.tool === "keypoints");
  // The card has the lower edge then.
  if (useEditor((s) => s.oneByOne)) return null;
  return <Hint text={text} busy={busy} touch={touch} once={!isNext} />;
}

const TOOLS: { name: ToolName; icon: LucideIcon; label: string; keys: string }[] = [
  { name: "select", icon: MousePointer2, label: "Select", keys: "v" },
  { name: "pan", icon: Hand, label: "Move the picture", keys: "h" },
  { name: "smart", icon: SquareDashedMousePointer, label: "Smart select", keys: "w" },
  { name: "box", icon: Square, label: "Box", keys: "b" },
  { name: "table", icon: Table2, label: "Table", keys: "t" },
  { name: "polygon", icon: PenTool, label: "Outline", keys: "p" },
  { name: "line", icon: Spline, label: "Line", keys: "l" },
  { name: "keypoints", icon: PersonStanding, label: "Keypoints", keys: "k" },
  { name: "brush", icon: Brush, label: "Brush", keys: "m" },
  { name: "grow", icon: Contrast, label: "Similar values", keys: "t" }, // only in scans
];

export const usableTools = (board: Board) =>
  TOOLS.filter(({ name }) => {
    const tool = board.tools.get(name);
    return tool ? board.canUse(tool) : name === "pan";
  }).map((tool) => ({ ...tool, keys: board.options.keys?.[tool.name] ?? tool.keys }));

/** Every key of the canvas. Where nothing can be drawn, those for looking at the picture. */
function Keys({ board }: { board: Board }) {
  const readOnly = useEditor((s) => s.readOnly);
  const paints = useBoardState(board, (s) => s.tool) === "brush";
  useBoardState(board, (s) => s.tools); // a new one has a key
  const { draws, stage } = board;
  const arrow = (keys: string, dx: number, dy: number) => {
    const by = (e: KeyboardEvent) => [dx, dy].map((d) => d * (e.shiftKey ? 10 : 1)) as Point;
    const isFirst = keys === "arrowleft";
    return [
      {
        keys: [keys, `shift+${keys}`],
        label: isFirst
          ? draws
            ? "Move what is selected by a pixel, or else the picture"
            : "Move the picture"
          : undefined,
        group: draws ? "Editing" : "View",
        repeat: true,
        run: (e: KeyboardEvent) => board.nudge(...by(e)),
      },
      draws && {
        keys: [`mod+${keys}`, `mod+shift+${keys}`],
        label: isFirst ? "Make a box smaller or larger by a pixel" : undefined,
        group: "Editing",
        repeat: true,
        when: () => board.selected.some((s) => s.kind === "bbox"),
        run: (e: KeyboardEvent) => board.stretch(...by(e)),
      },
    ].filter((shortcut) => !!shortcut);
  };
  const brush = (change: (now: BoardState["brush"]) => Partial<BoardState["brush"]>) => () => {
    const now = board.state.brush;
    board.set({ brush: { ...now, ...change(now) } });
  };
  const grow = (by: number) =>
    brush(({ size }) => ({ size: Math.max(2, Math.min(400, Math.round(size * by + by - 1))) }));

  const looking: Shortcut[] = [
    { keys: "f", label: "Show the whole picture", group: "View", run: () => stage.showAll() },
    {
      keys: ["+", "="],
      label: "Zoom in",
      group: "View",
      repeat: true,
      run: () => stage.zoom(1.25),
    },
    { keys: "-", label: "Zoom out", group: "View", repeat: true, run: () => stage.zoom(0.8) },
  ];
  const choosing: Shortcut[] = [
    {
      keys: "shift+f",
      label: "Zoom to the selection",
      group: "View",
      run: () => board.fitSelection(),
    },
    {
      // Where the picture plays, O alone is about time.
      keys: board.options.playKeys ? ["o", "shift+o"] : "o",
      label: "Hide or show all labels",
      group: "View",
      run: () => board.set({ peeking: !board.state.peeking }),
    },
    ...(board.options.playKeys
      ? []
      : [
          {
            keys: "shift+o",
            label: "Hide all but the selected, or show everything",
            group: "View",
            run: () => board.alone(),
          },
        ]),
    { keys: "mod+a", label: "Select all", group: "View", run: () => board.selectAll() },
    { keys: "mod+c", label: "Copy", group: "View", run: () => board.copy() },
    {
      keys: "tab",
      label: "Next label",
      group: "View",
      repeat: true,
      when: () => board.hasNext,
      run: () => {
        if (!board.skip()) board.step(1);
      },
    },
    {
      keys: "shift+tab",
      label: "Previous label",
      group: "View",
      repeat: true,
      when: () => board.hasNext,
      run: () => board.step(-1),
    },
    {
      keys: "escape",
      label: "Cancel, or select nothing",
      group: "View",
      when: () => board.canEscape,
      run: () => board.escape(),
    },
  ];
  useShortcuts(draws ? [...looking, ...choosing] : looking);
  const arrows = [
    ...arrow("arrowleft", -1, 0),
    ...arrow("arrowright", 1, 0),
    ...arrow("arrowup", 0, -1),
    ...arrow("arrowdown", 0, 1),
  ];
  const drawing = (): Shortcut[] => {
    const hasBoxes = board.canUse(board.tools.get("box")!);
    return [
      ...usableTools(board).map(({ name, label, keys }) => ({
        keys,
        label,
        group: "Tools",
        run: () => board.pickTool(name),
      })),
      {
        keys: "enter",
        label: "Finish drawing, or say that a suggestion is right",
        group: "Drawing",
        when: () => board.takesEnter,
        run: () => board.enter(),
      },
      {
        keys: "shift+b",
        label: hasBoxes ? "Put a box in the middle, for the arrow keys" : undefined,
        group: "Drawing",
        when: () => hasBoxes,
        run: () => board.placeBox(),
      },
      {
        keys: "s",
        label: "Snap to other labels",
        group: "Drawing",
        run: () => board.set({ snap: !board.state.snap }),
      },
      {
        keys: ["delete", "backspace"],
        label: "Delete, or take back a point",
        group: "Editing",
        repeat: true,
        run: (e) => {
          if (!board.back() && !e.repeat) board.delete();
        },
      },
      {
        keys: "mod+v",
        label: "Paste, also in the next task",
        group: "Editing",
        run: () => board.paste(),
      },
      {
        keys: "mod+d",
        label: "Duplicate",
        group: "Editing",
        run: () => {
          if (board.copy()) board.paste();
        },
      },
    ];
  };
  useShortcuts(draws ? [...drawing(), ...arrows] : arrows, !readOnly);
  // By themselves, because keys that come later win, and an editor may have its own arrow keys.
  useShortcuts(
    [
      { keys: "[", label: "Smaller brush", group: "Drawing", repeat: true, run: grow(0.85) },
      { keys: "]", label: "Larger brush", group: "Drawing", repeat: true, run: grow(1.18) },
      {
        keys: "e",
        label: "Erase",
        group: "Drawing",
        run: brush(({ erase }) => ({ erase: !erase })),
      },
    ],
    paints && !readOnly,
  );
  return null;
}

/** The buttons for the tools that the label schema allows. */
export function BoardTools({
  board,
  children,
}: {
  board: Board;
  /** Tools that only this editor has. */
  children?: ReactNode;
}) {
  const tool = useBoardState(board, (s) => s.tool);
  const snap = useBoardState(board, (s) => s.snap);
  const brush = useBoardState(board, (s) => s.brush);
  useBoardState(board, (s) => s.tools); // a new one gets a button
  const pick = (name: ToolName) => {
    board.pickTool(name);
    board.stage.host.focus({ preventScroll: true });
  };
  if (!board.draws) return null;
  return (
    <>
      {usableTools(board).map(({ name, icon, label, keys }, i) => (
        <ToolItem key={name} divided={i === 2}>
          <ToolButton
            icon={icon}
            label={label}
            keys={keys}
            active={tool === name}
            onClick={() => pick(name)}
          />
        </ToolItem>
      ))}
      {children}
      <Divider />
      {tool === "brush" && (
        <ToolButton
          icon={Eraser}
          label="Erase"
          keys="e"
          active={brush.erase}
          onClick={() => board.set({ brush: { ...brush, erase: !brush.erase } })}
        />
      )}
      <ToolButton
        icon={Magnet}
        label="Snap to other labels"
        keys="s"
        active={snap}
        onClick={() => board.set({ snap: !snap })}
      />
    </>
  );
}

const ToolItem = ({ divided, children }: { divided: boolean; children: ReactNode }) => (
  <>
    {divided && <Divider />}
    {children}
  </>
);

/** Zoom, and how labels look. Works also for people who only look. */
export function BoardBar({ board, children }: { board: Board; children?: ReactNode }) {
  const scale = useBoardState(board, (s) => s.scale);
  const { stage } = board;
  return (
    <>
      <IconButton icon={Minus} label="Zoom out" keys="-" onClick={() => stage.zoom(0.8)} />
      <button
        type="button"
        title="Show it at its real size"
        onClick={() => stage.zoomTo(1 / (window.devicePixelRatio || 1))}
        className="num h-7 min-w-12 rounded-sm text-caption text-ink-2 hover:bg-hover"
      >
        {percentOf(scale * (window.devicePixelRatio || 1))}
      </button>
      <IconButton icon={Plus} label="Zoom in" keys="+" onClick={() => stage.zoom(1.25)} />
      <IconButton
        icon={Maximize}
        label="Show the whole picture"
        keys="f"
        onClick={() => stage.showAll()}
      />
      <Popover
        align="center"
        className="w-64 space-y-4"
        trigger={<IconButton icon={SlidersHorizontal} label="How things look" />}
      >
        <Looks board={board} />
        {children}
      </Popover>
    </>
  );
}

/** The settings of the canvas that people change now and then. */
export function Looks({ board }: { board: Board }) {
  const look = useBoardState(board, (s) => s.look);
  const brush = useBoardState(board, (s) => s.brush);
  const paints = useBoardState(board, (s) => s.tool) === "brush";
  const peeking = useBoardState(board, (s) => s.peeking);
  const snap = useBoardState(board, (s) => s.snap);
  const touch = useBoardState(board, (s) => s.touch);
  const readOnly = useEditor((s) => s.readOnly);
  if (!board.draws) return null;
  return (
    <>
      <Adjust label="Fill of labels" value={percentOf(look.fill)}>
        <Slider
          aria-label="Fill of labels"
          min={0}
          max={0.33}
          step={0.01}
          value={look.fill}
          onChange={(fill) => board.set({ look: { ...look, fill } })}
        />
      </Adjust>
      {paints && !readOnly && (
        <Adjust label="Brush" value={`${brush.size}`}>
          <Slider
            aria-label="Size of the brush"
            min={2}
            max={200}
            step={1}
            value={Math.min(brush.size, 200)}
            onChange={(size) => board.set({ brush: { ...brush, size } })}
          />
        </Adjust>
      )}
      <Checkbox checked={look.names} onChange={(names) => board.set({ look: { ...look, names } })}>
        Show the name of every label
      </Checkbox>
      <Checkbox checked={peeking} onChange={(on) => board.set({ peeking: on })}>
        Hide all labels
      </Checkbox>
      {touch && !readOnly && (
        <Checkbox checked={snap} onChange={(snap) => board.set({ snap })}>
          Snap to other labels
        </Checkbox>
      )}
      {(paints || touch) && !readOnly && board.canUse(board.tools.get("brush")!) && (
        <Checkbox
          checked={brush.protect}
          onChange={(protect) => board.set({ brush: { ...brush, protect } })}
        >
          Do not paint over other masks
        </Checkbox>
      )}
    </>
  );
}

const percentOf = (share: number) => `${Math.round(share * 100)}%`;

/** A setting with its value, in the popover of BoardBar. */
export function Adjust({
  label,
  value,
  children,
}: {
  label: string;
  value?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <p className="mb-1.5 flex justify-between text-caption text-ink-2">
        {label}
        {value && <span className="num text-ink-3">{value}</span>}
      </p>
      {children}
    </div>
  );
}
