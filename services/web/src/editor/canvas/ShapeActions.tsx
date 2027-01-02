/** What can be done with selected labels: another kind of shape, join, cut out, fewer points. */
import {
  ArrowLeftRight,
  Copy,
  EyeOff,
  Focus,
  Layers,
  type LucideIcon,
  PenTool,
  RotateCwSquare,
  ScanSearch,
  Scissors,
  Shapes,
  Spline,
  Square,
  SquareDashed,
  SquareStack,
  SquaresUnite,
  Trash2,
  Users,
  ZoomIn,
} from "lucide-react";
import { useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { plural } from "@/lib/format";
import { CROWD } from "@/lib/labels";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, type MenuEntry, Swatch, Tooltip, toast } from "@/ui";
import { useClasses, useEditor, useNumbers } from "../context";
import { useLinkEntries } from "../panels/Relations";
import type { EditorSession } from "../session";
import { isSuggestion, isTrack, type Label, type ObjectClass, type ShapeKind } from "../types";
import type { Board } from "./board";
import { cutOut, fewerPoints, isArea, join, toBox, toMask, toPolygon } from "./convert";
import { round, type Shape, type ShapeData } from "./geometry";
import { swapped } from "./sides";

interface Action {
  /** People need it the moment these labels are selected. Everything else is in the menu. */
  isNext?: boolean;
  label: string;
  icon: LucideIcon;
  keys?: string;
  run: () => void;
}
interface Chosen {
  shape: Shape;
  label: Label;
  owner: ObjectClass;
}
type Edits = Map<string, { kind: ShapeKind; data: ShapeData } | null>;
/** Two outlines of one edge, drawn by hand, are up to so many pixels of the screen apart. */
const STRIP = 8;

const TARGETS = [
  { kind: "polygon", icon: PenTool, label: "Turn into an outline" },
  { kind: "mask", icon: Shapes, label: "Turn into a mask" },
  { kind: "bbox", icon: Square, label: "Turn into a box" },
] as const;

/** The labels that are selected, in the order they were chosen. Tracks of a video keep theirs. */
function useChosen(board: Board | null): Chosen[] {
  const selected = useEditor((s) => s.selected);
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const classes = useClasses();
  if (!board || readOnly) return [];
  return [...selected].flatMap((id) => {
    const label = labels.get(id);
    const shape = board.shape(id);
    const owner = label && classes.get(label.class_id);
    return label && shape && owner && !isTrack(label.data) ? [{ shape, label, owner }] : [];
  });
}

function actionsFor(board: Board, chosen: Chosen[]): Action[] {
  if (!chosen.length) return [];
  const { width, height } = board.stage;
  const [first, last] = [chosen[0]!, chosen.at(-1)!];
  const areas = chosen.every((c) => isArea(c.shape.kind));
  const actions: Action[] = [];

  for (const { kind, icon, label } of TARGETS) {
    const fitting = chosen.filter(
      ({ shape, owner }) =>
        shape.kind !== kind &&
        owner.kinds.includes(kind) &&
        (kind === "bbox" || isArea(shape.kind)),
    );
    if (!fitting.length) continue;
    const run = () => {
      const edits: Edits = new Map();
      for (const { shape } of fitting) {
        const data =
          kind === "bbox"
            ? toBox(shape)
            : kind === "mask"
              ? toMask(shape, width, height)
              : toPolygon(shape);
        if (data) edits.set(shape.id, { kind, data });
      }
      board.reshape(edits);
    };
    actions.push({ label, icon, run });
  }

  if (chosen.length > 1 && areas) {
    if (chosen.every((c) => c.owner === first.owner))
      actions.push({
        isNext: true,
        label: "Join into one",
        icon: SquaresUnite,
        keys: "j",
        run: () => {
          const shapes = chosen.map((c) => c.shape);
          const joined = join(shapes, first.owner.kinds, width, height);
          if (joined)
            board.session.merge(
              chosen.map((c) => c.label.id),
              { kind: joined.kind, data: board.fresh(joined.data) } as Pick<Label, "kind" | "data">,
            );
        },
      });
    const others = chosen
      .slice(0, -1)
      .filter(({ owner }) => owner.kinds.includes("polygon") || owner.kinds.includes("mask"));
    if (others.length)
      actions.push({
        isNext: true,
        label: `Cut ${last.owner.name} out of the ${others.length > 1 ? "others" : "other"}`,
        icon: Scissors,
        keys: "x",
        run: () => {
          const edits: Edits = new Map();
          for (const { shape, owner } of others)
            edits.set(
              shape.id,
              cutOut(shape, last.shape, owner.kinds, width, height, board.px(STRIP)),
            );
          const covered = [...edits.values()].filter((e) => !e).length;
          if (covered)
            toast(`${plural(covered, "label")} would be gone completely, so nothing was cut`);
          else board.reshape(edits);
        },
      });
  }

  const bodies = chosen.flatMap(({ shape }) => {
    const data = shape.kind === "keypoints" && swapped(shape.data, shape.skeleton);
    return data ? [[shape.id, data] as const] : [];
  });
  if (bodies.length)
    actions.push({
      label: "Swap left and right",
      icon: ArrowLeftRight,
      keys: "x",
      run: () => board.apply(new Map(bodies)),
    });

  // An upright box has its front above. That matters only where boxes are turned.
  const turns = board.shapes.some((s) => s.kind === "bbox" && s.data.r);
  const turned = chosen.flatMap(({ shape }) =>
    turns && shape.kind === "bbox" ? [{ id: shape.id, box: shape.data }] : [],
  );
  if (turned.length)
    actions.push({
      label: "Turn the front to the next side",
      icon: RotateCwSquare,
      keys: "t",
      run: () =>
        board.apply(
          new Map(
            turned.map(({ id, box: { x, y, w, h, r } }) => {
              const angle = round(((r ?? 0) + 90) % 360);
              const box = { x: round(x + (w - h) / 2), y: round(y + (h - w) / 2), w: h, h: w };
              return [id, { ...box, ...(angle && { r: angle }) }];
            }),
          ),
        ),
    });

  const lines = chosen.filter(({ shape }) => ["polygon", "polyline"].includes(shape.kind));
  if (lines.length)
    actions.push({
      label: "Fewer points",
      icon: Spline,
      run: () => {
        const edits: Edits = new Map();
        for (const { shape } of lines) {
          const data = fewerPoints(shape, board.px(1));
          if (data) edits.set(shape.id, { kind: shape.kind, data });
        }
        if (edits.size) board.reshape(edits);
        else toast("Every point is needed at this zoom");
      },
    });
  return actions;
}

/** Whether something can look like these: one class, and shapes with an inside. */
export const hasLikes = (chosen: readonly Pick<Chosen, "shape" | "owner">[]): boolean =>
  chosen.length > 0 &&
  chosen.every(({ shape, owner }) => isArea(shape.kind) && owner === chosen[0]!.owner);

/** Buttons for the bar, and the keys of everything that can be done with the selected shapes. */
export function ShapeActions({ board }: { board: Board }) {
  const chosen = useChosen(board);
  const actions = actionsFor(board, chosen);
  const findRest = useStore(board.store, (s) => s.findRest);
  const hasRest = findRest && hasLikes(chosen);
  useShortcuts(
    actions.flatMap(({ label, keys, run }) =>
      keys ? [{ keys, label, group: "Editing", run }] : [],
    ),
    actions.length > 0,
  );
  return (
    <>
      {/* Whoever drew one wants the others next. Of a suggestion they say first whether it is right. */}
      {hasRest &&
        (chosen.some((c) => isSuggestion(c.label)) ? (
          <IconButton
            icon={ScanSearch}
            label="Find everything that looks like it"
            keys="shift+j"
            onClick={findRest}
          />
        ) : (
          <Tooltip content="Everything that looks like it" keys="shift+j">
            <Button size="sm" variant="ghost" icon={ScanSearch} onClick={findRest}>
              Find the rest
            </Button>
          </Tooltip>
        ))}
      {actions
        .filter((a) => a.isNext)
        .map(({ label, icon, keys, run }) => (
          <IconButton key={label} icon={icon} label={label} keys={keys} onClick={run} />
        ))}
    </>
  );
}

/** The attribute that says "a crowd", when all of these classes have it. */
const crowdOf = (owners: readonly ObjectClass[]): string | undefined =>
  CROWD.find(
    (id) =>
      owners.length > 0 &&
      owners.every((o) => o.attributes?.some((a) => a.id === id && a.type === "boolean")),
  );

/** Says that the selected labels are crowds, or that they are not. */
export function toggleCrowd(session: EditorSession): void {
  const { labels, selected, workspace, readOnly } = session.state;
  const chosen = [...selected].flatMap((id) => labels.get(id) ?? []);
  const { classes = [] } = workspace.label_schema;
  const crowd = crowdOf(chosen.flatMap((l) => classes.find((c) => c.id === l.class_id) ?? []));
  if (!crowd || readOnly) return;
  const on = !chosen.every((l) => l.attributes[crowd] === true);
  session.change((draft) => {
    for (const { id } of chosen) {
      const label = draft.get(id);
      if (label) draft.put({ ...label, attributes: { ...label.attributes, [crowd]: on } });
    }
  });
}

const nothing = () => () => {};

/** The menu on a right click. */
export function useLabelMenu(board: Board | null): MenuEntry[] {
  const asked = useSyncExternalStore(
    board?.store.subscribe ?? nothing,
    () => board?.state.asked ?? null,
  );
  const chosen = useChosen(board);
  const selected = useEditor((s) => s.selected);
  const readOnly = useEditor((s) => s.readOnly);
  const classes = useClasses();
  const numbers = useNumbers();
  const links = useLinkEntries();
  if (!board || readOnly || !selected.size) return [];
  const { session } = board;
  const { touch } = board.state;
  const kinds = board.selected.map((s) => s.kind);
  const fitting = [...classes.values()].filter((c) => kinds.every((k) => c.kinds.includes(k)));
  const actions = actionsFor(board, chosen);
  const current = session.state.labels.get([...selected][0]!)?.class_id;
  const crowd = crowdOf(chosen.map((c) => c.owner)) ?? null;
  // Among many labels, the one that is meant often lies under others.
  const here = asked ? board.under(asked) : [];
  return [
    here.length > 1 && {
      label: "Select another one here",
      icon: Layers,
      items: here.map((s) => ({
        label: (
          <span className="flex items-center gap-2" onPointerEnter={() => session.hover(s.id)}>
            <Swatch color={s.color} />
            {s.name} {numbers.get(s.id)}
          </span>
        ),
        checked: selected.has(s.id),
        onSelect: () => session.select([s.id]),
      })),
    },
    here.length > 1 && "line",
    crowd !== null && {
      label: "A crowd, not one object",
      icon: Users,
      keys: "g",
      checked: chosen.every((c) => c.label.attributes[crowd] === true),
      onSelect: () => toggleCrowd(session),
    },
    crowd !== null && "line",
    fitting.length > 1 && {
      label: "Class",
      items: fitting.map((c) => ({
        label: (
          <span className="flex items-center gap-2">
            <Swatch color={c.color} />
            {c.name}
          </span>
        ),
        checked: c.id === current,
        onSelect: () => session.reclass(selected, c.id),
      })),
    },
    fitting.length > 1 && "line",
    ...links,
    !!board.state.findRest &&
      hasLikes(chosen) && {
        label: "Find the rest",
        icon: ScanSearch,
        keys: "shift+j",
        onSelect: board.state.findRest,
      },
    ...actions.map(({ label, icon, keys, run }) => ({ label, icon, keys, onSelect: run })),
    // With keys, holding Alt does the same.
    touch &&
      chosen.length === 1 &&
      isArea(chosen[0]!.shape.kind) &&
      chosen[0]!.shape.kind !== "bbox" && {
        label: "Add a part or a hole",
        icon: SquareDashed,
        onSelect: () => {
          board.pickTool("polygon");
          board.store.setState({ alt: true });
          board.tell();
        },
      },
    (actions.length > 0 || touch) && "line",
    {
      label: "Duplicate",
      icon: SquareStack,
      keys: "mod+d",
      onSelect: () => {
        board.copy();
        board.paste();
      },
    },
    { label: "Copy", icon: Copy, keys: "mod+c", onSelect: () => board.copy() },
    { label: "Zoom in on it", icon: ZoomIn, keys: "shift+f", onSelect: () => board.fitSelection() },
    { label: "Hide", icon: EyeOff, onSelect: () => session.hide(selected) },
    board.shapes.length > board.selected.length && {
      label: "Hide the others",
      icon: Focus,
      keys: board.options.playKeys ? undefined : "shift+o",
      onSelect: () => board.alone(),
    },
    "line",
    {
      label: "Delete",
      icon: Trash2,
      keys: "delete",
      danger: true,
      onSelect: () => session.remove(selected),
    },
  ];
}
