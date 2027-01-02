/**
 * The selected table as it comes out, below the page, and what can be done with its chosen cells,
 * which takes the place of the bar between the two. The table has the keyboard while a cell is chosen:
 * arrows walk, typing replaces the text, Enter goes on. A click on a cell shows it on the page too.
 */
import { Trash2, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { type Shortcut, useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Tooltip } from "@/ui";
import type { Board } from "../canvas/board";
import { formOf, visiblePart } from "../canvas/draw";
import { type Bounds, within } from "../canvas/geometry";
import { useClasses, useEditor, useSession } from "../context";
import { useSmall } from "../Frame";
import { isSuggestion, type LabelOf } from "../types";
import { Bar } from "../WorkBar";
import { CellTool } from "./CellTool";
import { countOf, meet, type Range, rangeOf, type Table } from "./grid";

interface Draft {
  readonly text: string;
  readonly changes: boolean;
  /** The cell it is for, which may not be the chosen one any more. */
  readonly row: number;
  readonly column: number;
}

/** Lets people correct tables on a board, and returns the selected one to show it with TableDock. */
export function useTable(board: Board | null): {
  cells: CellTool | null;
  label: LabelOf<"table"> | null;
} {
  const cells = useMemo(() => board && new CellTool(board), [board]);
  useEffect(() => {
    if (!board) return;
    board.parts = cells;
    return () => {
      board.parts = null;
    };
  }, [board, cells]);
  const label = useEditor((s) => {
    const [id] = s.selected;
    const label = id && s.selected.size === 1 ? s.labels.get(id) : undefined;
    return label?.kind === "table" ? label : null;
  });
  return { cells, label };
}

/** How large a table is, such as "6 rows, 4 columns". */
export const sizeOfTable = (table: Table): string =>
  `${plural(countOf(table, "row"), "row")}, ${plural(countOf(table, "column"), "column")}`;

/** What can be done with the chosen cells or the chosen line. Without any, what is given. */
export function CellsNext({ cells, children }: { cells: CellTool; children: ReactNode }) {
  const small = useSmall();
  const readOnly = useEditor((s) => s.readOnly);
  useEditor((s) => s.labels); // undoing may have changed what is chosen
  useEditor((s) => s.selected);
  useStore(cells.store);
  const { range, line } = cells.chosen;
  if (readOnly || (!range && !line)) return children;
  const isOne = !!range && (cells.splits || !isMany(range));
  const hold = { onPointerDown: (e: React.PointerEvent) => e.preventDefault() }; // the table keeps the keyboard
  const what = line
    ? `Line between two ${line.side}s`
    : isOne
      ? `Row ${range!.row + 1}, column ${range!.column + 1}`
      : `${plural(range!.toRow - range!.row + 1, "row")}, ${plural(range!.toColumn - range!.column + 1, "column")}`;
  const buttons = (
    <>
      <span className="num mr-2 whitespace-nowrap text-ink-2 max-md:hidden">{what}</span>
      <span className="flex-1" />
      {range && isMany(range) && (
        <Tooltip content={cells.splits ? "Split this cell" : "Merge these cells"} keys="hold+m">
          <Button size="sm" variant="ghost" onClick={() => cells.mergeOrSplit()} {...hold}>
            {cells.splits ? "Split" : "Merge"}
          </Button>
        </Tooltip>
      )}
      {range &&
        (["row", "column"] as const).map((side) => (
          <Tooltip
            key={side}
            content={
              side === "row"
                ? "These rows are headers of the columns"
                : "These columns are headers of the rows"
            }
            keys={side === "row" ? "hold+h" : "hold+shift+h"}
          >
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={cells.isHeaded(side)}
              className="aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
              onClick={() => cells.head(side)}
              {...hold}
            >
              {side === "row" ? "Header rows" : "Header columns"}
            </Button>
          </Tooltip>
        ))}
      {line && (
        <IconButton
          icon={Trash2}
          label="Remove this line"
          keys="backspace"
          onClick={() => cells.removeLine()}
        />
      )}
      <IconButton icon={X} label="Done" keys="escape" onClick={() => cells.clear()} {...hold} />
    </>
  );
  if (!small) return <Bar label="What is chosen in the table">{buttons}</Bar>;
  return (
    <div className="scroll-x flex h-13 shrink-0 items-center gap-1 px-3 [&>*]:shrink-0">
      {buttons}
    </div>
  );
}

const isMany = (range: Range): boolean => range.row < range.toRow || range.column < range.toColumn;

export function TableDock({
  board,
  cells,
  label,
}: {
  board: Board;
  cells: CellTool;
  label: LabelOf<"table">;
}) {
  const session = useSession();
  const owner = useClasses().get(label.class_id);
  const readOnly = useEditor((s) => s.readOnly);
  const edits = useStore(cells.store, (s) => s.edits);
  useStore(cells.store); // what is chosen is read below, where undoing may have changed it
  const { range, line } = cells.chosen;
  const { cell } = cells;
  const table = label.data;
  const field = useRef<HTMLTextAreaElement>(null);
  const sheet = useRef<HTMLTableElement>(null);
  /** What is being typed. It replaces the text, or else changes it, and then arrows move the caret. */
  const [draft, setDraft] = useState<Draft | null>(null);

  const { stage } = board;
  // The page keeps its size while the table takes room below it, and the table stays in sight.
  useLayoutEffect(() => {
    stage.fitted = false;
  }, [stage]);
  useEffect(() => {
    const timer = setTimeout(() => {
      const found = board.boundsOf([label.id]);
      // The name of the class is above the table, and nothing of the first row may be under it.
      const bounds = found && { ...found, y0: found.y0 - board.px(20) };
      const seen = visiblePart(stage.view, stage.host.clientWidth, stage.host.clientHeight);
      const isNear = bounds && bounds.y1 - bounds.y0 < seen.y1 - seen.y0;
      if (bounds && isNear && !within(bounds, seen)) stage.reveal(bounds);
    }, 60); // ms, until the page has its new size
    return () => clearTimeout(timer);
  }, [board, stage, label.id]);

  // A press on the page chooses a cell, which then has the keyboard, and the page would take it back.
  useEffect(() => {
    const stay = (e: MouseEvent) => document.activeElement === field.current && e.preventDefault();
    stage.host.addEventListener("mousedown", stay);
    return () => stage.host.removeEventListener("mousedown", stay);
  }, [stage]);

  const place = cell && `${label.id} ${cell.row} ${cell.column}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for everything that is chosen
  useEffect(() => {
    if (!range) {
      if (document.activeElement === field.current) stage.host.focus({ preventScroll: true });
      return;
    }
    if (!board.state.touch) field.current?.focus({ preventScroll: true });
    sheet.current?.querySelector("[data-first]")?.scrollIntoView({ block: "nearest" });
    const bounds = cells.bounds;
    if (!bounds) return;
    const part: Bounds = formOf({ kind: "bbox", data: bounds }).bounds;
    const seen = visiblePart(stage.view, stage.host.clientWidth, stage.host.clientHeight);
    if (!within(part, seen) && part.x1 - part.x0 < seen.x1 - seen.x0) stage.reveal(part);
  }, [label.id, range]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another cell begins with its own text
  useEffect(() => keep(), [place]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody asks for it
  useEffect(() => {
    if (edits && cell && !readOnly) change();
  }, [edits]);

  const type = (text: string, changes: boolean) =>
    cell && setDraft({ text, changes, row: cell.row, column: cell.column });
  const change = () => {
    type(cell?.text ?? "", true);
    field.current?.focus({ preventScroll: true });
  };
  const keep = () => {
    if (draft) cells.write(draft.text, draft);
    setDraft(null);
  };

  // The field lies over the cell, so that it stays the same one while people walk.
  const [spot, setSpot] = useState<{ left: number; top: number; width: number; height: number }>();
  const measure = useCallback(() => {
    const first = sheet.current?.querySelector<HTMLElement>("[data-first]");
    if (!first) return setSpot(undefined);
    const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = first;
    setSpot({ left, top, width, height });
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: whatever changes where the cell is
  useLayoutEffect(measure, [measure, place, table]);

  const command = (keys: string, name: string, run: () => void, when = true): Shortcut => ({
    ...{ keys, label: name, group: "Table", inFields: true, run },
    when: () => when && !readOnly,
  });
  const arrow = (name: string, dx: number, dy: number): Shortcut => ({
    keys: [`arrow${name}`, `shift+arrow${name}`],
    label: name === "left" ? "Go to the cells, or move the chosen line" : undefined,
    group: "Table",
    repeat: true,
    run: (e) => {
      const by = (line?.side === "row" ? dy : dx) * (e.shiftKey ? 10 : 1);
      if (!line) cells.walk(dx, dy);
      else if (by) cells.nudge(by);
    },
  });
  useShortcuts([
    command("hold+m", "Merge the chosen cells, or split one", () => cells.mergeOrSplit(), !!range),
    command("hold+h", "Make rows headers, or not", () => cells.head("row"), !!range),
    command("hold+shift+h", "Make columns headers, or not", () => cells.head("column"), !!range),
    ...[arrow("left", -1, 0), arrow("right", 1, 0), arrow("up", 0, -1), arrow("down", 0, 1)],
    {
      keys: "enter",
      label: "Go to the first cell",
      group: "Table",
      when: () => !board.takesEnter && !line && !isSuggestion(label),
      run: () => cells.walk(0, 0),
    },
    {
      keys: ["backspace", "delete"],
      label: "Remove the chosen line",
      group: "Table",
      when: () => !!line && !readOnly,
      run: () => cells.removeLine(),
    },
    { keys: "escape", when: () => !!line || !!range, run: () => cells.clear() },
  ]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.altKey) return;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const way = arrows[e.key];
    if (e.metaKey || e.ctrlKey) {
      if (e.key === "Enter") return keep(); // and then the task is submitted
      if (e.key.toLowerCase() !== "z" || draft) return;
      if (e.shiftKey) session.redo();
      else session.undo();
    } else if (e.key === "Escape") {
      if (draft) setDraft(null);
      else cells.clear();
    } else if (e.key === "Enter" || e.key === "Tab") {
      keep();
      cells.goOn(e.shiftKey ? -1 : 1);
    } else if (way && !draft?.changes) {
      keep();
      cells.walk(...way, e.shiftKey && !draft);
    } else if (e.key === "F2" && !draft) change();
    else if ((e.key === "Backspace" || e.key === "Delete") && !draft) cells.write("");
    else return;
    e.preventDefault();
  };

  // --- The pointer on the table --------------------------------------------------------------------

  const cellOf = (e: { target: EventTarget }) => {
    const index = (e.target as Element).closest<HTMLElement>("[data-cell]")?.dataset.cell;
    return index === undefined ? undefined : table.cells[Number(index)];
  };
  const press = (e: React.PointerEvent) => {
    const next = cellOf(e);
    if (!next || e.button) return;
    const isTouch = e.pointerType === "touch";
    if (isTouch) return; // a finger scrolls, and a tap is a click
    e.preventDefault(); // the field keeps the focus
    keep();
    if (e.shiftKey && cell) cells.reachTo(next);
    else cells.chooseCell(next);
  };
  const tap = (e: React.MouseEvent) => {
    const next = cellOf(e);
    if (!next || (e.nativeEvent as PointerEvent).pointerType !== "touch") return;
    keep();
    if (next === cell && !readOnly) change();
    else cells.chooseCell(next);
  };
  const drag = (e: React.PointerEvent) => {
    const next = e.buttons === 1 && e.pointerType !== "touch" ? cellOf(e) : undefined;
    if (next && cell) cells.reachTo(next);
  };

  const [rows, columns] = [countOf(table, "row"), countOf(table, "column")];
  return (
    <section
      aria-label={`${owner?.name ?? "Table"} with ${plural(rows, "row")} and ${plural(columns, "column")}`}
      className="flex max-h-[38dvh] min-h-0 flex-col bg-surface"
    >
      <div className="relative min-h-0 flex-1 overflow-auto overscroll-contain">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the field over the chosen cell has the keys */}
        <table
          ref={sheet}
          className="w-full cursor-default select-none border-separate border-spacing-0 text-small"
          onPointerDown={press}
          onPointerOver={drag}
          onClick={tap}
          onDoubleClick={(e) => cellOf(e) && !readOnly && change()}
        >
          <tbody>
            <Rows table={table} range={range} first={cell} />
          </tbody>
        </table>
        {!readOnly && (
          <textarea
            ref={field}
            tabIndex={-1}
            aria-label={cell ? `Text of row ${cell.row + 1}, column ${cell.column + 1}` : "Text"}
            spellCheck={false}
            style={spot ?? { left: 0, top: 0, width: 1, height: 1 }}
            value={draft?.text ?? ""}
            onChange={(e) => type(e.target.value, draft?.changes ?? false)}
            onKeyDown={onKeyDown}
            onBlur={keep}
            className={cn(
              "absolute min-h-fit resize-none bg-surface px-2.5 py-1.5 text-ink outline-none ring-2 ring-accent ring-inset field-sizing-content max-md:py-3 max-md:text-base",
              !draft && "pointer-events-none opacity-0",
            )}
          />
        )}
      </div>
    </section>
  );
}

function Rows({
  table,
  range,
  first,
}: {
  table: Table;
  range: ReturnType<typeof rangeOf> | null;
  first: Table["cells"][number] | undefined;
}) {
  const rows = Array.from({ length: countOf(table, "row") }, (): number[] => []);
  for (const [index, cell] of table.cells.entries()) rows[cell.row]?.push(index);
  return rows.map((indexes, row) => (
    <tr key={row}>
      {indexes.map((index) => {
        const cell = table.cells[index]!;
        const isChosen = !!range && meet(rangeOf(cell), range);
        const Cell = cell.header ? "th" : "td";
        return (
          <Cell
            key={cell.column}
            data-cell={index}
            data-first={cell === first || undefined}
            rowSpan={cell.row_span ?? 1}
            colSpan={cell.column_span ?? 1}
            scope={cell.header === "row" ? "row" : cell.header ? "col" : undefined}
            className={cn(
              "h-8 min-w-12 max-w-80 border-line border-r border-b px-2.5 py-1.5 text-left align-top font-normal max-md:h-11",
              cell.header && "bg-sunken font-semibold",
              isChosen && "bg-accent-soft text-accent-ink",
              cell === first && "ring-2 ring-accent ring-inset",
            )}
          >
            {cell.text}
          </Cell>
        );
      })}
    </tr>
  ));
}
