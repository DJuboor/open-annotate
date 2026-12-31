/**
 * The canvas for people who work with their fingers. On a phone the classes are a row of chips
 * above the sheet, and below them is one bar that holds what makes sense now: the tools, what can
 * be done with the selected label, or the way on while something is being drawn. On a tablet,
 * where the tools stay at the side, only the last two float over the picture.
 */
import {
  Brush,
  Check,
  ChevronDown,
  ClipboardPaste,
  Copy,
  Ellipsis,
  Eraser,
  EyeOff,
  Maximize,
  ScanSearch,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { plural } from "@/lib/format";
import {
  Button,
  IconButton,
  Menu,
  type MenuEntry,
  OptionList,
  Popover,
  Slider,
  Swatch,
} from "@/ui";
import { useClasses, useEditor, useNumbers, useSession } from "../context";
import { Divider, ToolButton, useSmall } from "../Frame";
import { ClassChips, SEARCH_FROM, useClassOptions } from "../panels/ClassChips";
import type { Board } from "./board";
import { Looks, usableTools, useBoardState } from "./Canvas";
import { isArea } from "./convert";
import { useLabelMenu } from "./ShapeActions";

/** How much of the sheet shows below the two rows: its grip and one line. */
export const PEEK = 70;

/** The two rows above the sheet of a phone. */
export function ThumbBar({
  board,
  onDetails,
  look,
  acts,
  instead,
  aside,
  onRight,
  children,
}: {
  board: Board;
  /** Says that the selected suggestions are right. */
  onRight?: () => void;
  /** What only this editor can do with the selected labels. */
  acts?: MenuEntry[];
  /** Takes the place of the tools, where drawing is not what comes next. */
  instead?: ReactNode;
  /** Opens the sheet, where the details of what is selected are. */
  onDetails: () => void;
  /** More settings for how things look. */
  look?: ReactNode;
  /** What works also for people who only look. */
  aside?: ReactNode;
  /** Tools that only this editor has. */
  children?: ReactNode;
}) {
  const now = useNow(board, { onDetails, acts, onRight }) ?? instead;
  const { stage } = board;
  const session = useSession();
  const tool = useBoardState(board, (s) => s.tool);
  const copied = useBoardState(board, (s) => s.copied);
  const readOnly = useEditor((s) => s.readOnly);
  const canUndo = useEditor((s) => s.canUndo);
  return (
    <div className="shrink-0">
      <ClassChips />
      <div className="scroll-x flex h-13 items-center gap-0.5 px-2 [&>*]:shrink-0">
        {now || (
          <>
            {!readOnly && board.draws && (
              <>
                <IconButton
                  icon={Undo2}
                  label="Undo the last change"
                  size="md"
                  disabled={!canUndo}
                  onClick={() => session.undo()}
                />
                <Divider vertical />
                {usableTools(board)
                  .filter(({ name }) => name !== "pan") // two fingers do that with every tool
                  .map(({ name, icon, label }) => (
                    <ToolButton
                      key={name}
                      icon={icon}
                      label={label}
                      active={tool === name}
                      onClick={() => board.pickTool(name)}
                    />
                  ))}
                {children}
                {copied > 0 && (
                  <IconButton
                    icon={ClipboardPaste}
                    label="Paste"
                    size="md"
                    onClick={() => board.paste()}
                  />
                )}
              </>
            )}
            <span className="min-w-0 flex-1 max-md:shrink" />
            {aside}
            <IconButton
              icon={Maximize}
              label="Show the whole picture"
              size="md"
              onClick={() => stage.showAll()}
            />
            <Popover
              align="end"
              className="w-72 space-y-4"
              trigger={<IconButton icon={SlidersHorizontal} label="How things look" size="md" />}
            >
              <Looks board={board} />
              {look}
            </Popover>
          </>
        )}
      </div>
    </div>
  );
}

interface ForSelected {
  onDetails?: () => void;
  acts?: MenuEntry[];
  onRight?: () => void;
}

/** What makes sense now, over the picture of a screen that is touched but not small. */
export function FloatingBar({ board, ...rest }: { board: Board } & ForSelected) {
  const now = useNow(board, rest);
  const isTouched = useBoardState(board, (s) => s.touch);
  const small = useSmall();
  if (!now || !isTouched || small) return null;
  return (
    <div className="-translate-x-1/2 absolute bottom-4 left-1/2 flex min-w-80 max-w-[94%] items-center gap-0.5 rounded-lg bg-raised p-1.5 shadow-pop">
      {now}
    </div>
  );
}

/** The buttons for the moment, or null while the tools are what matters. */
function useNow(board: Board, rest: ForSelected): ReactNode {
  const busy = useBoardState(board, (s) => s.busy);
  const alt = useBoardState(board, (s) => s.alt);
  const buttons = useBoardState(board, (s) => s.buttons);
  const tool = useBoardState(board, (s) => s.tool);
  const readOnly = useEditor((s) => s.readOnly);
  const isSelected = useEditor((s) => s.selected.size > 0);
  if (readOnly) return null;
  if (tool === "brush") return <Painting board={board} />;
  if (busy || alt || buttons.skip) {
    return (
      <>
        <IconButton icon={X} label="Cancel" size="md" onClick={() => board.dismiss()} />
        {busy && (
          <IconButton
            icon={Undo2}
            label="Take back the last step"
            size="md"
            onClick={() => board.back()}
          />
        )}
        <span className="flex-1" />
        {buttons.alt && (
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={alt}
            className="px-2.5 aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
            onClick={() => board.store.setState({ alt: !alt })}
          >
            {buttons.alt}
          </Button>
        )}
        {buttons.skip && (
          <Button size="sm" variant="ghost" className="px-2.5" onClick={() => board.press("skip")}>
            {buttons.skip}
          </Button>
        )}
        {buttons.finish && (
          <Button size="sm" onClick={() => board.press("finish")}>
            {buttons.finish}
          </Button>
        )}
      </>
    );
  }
  return isSelected ? <SelectedShapes board={board} {...rest} /> : null;
}

function SelectedShapes({ board, onDetails, acts, onRight }: { board: Board } & ForSelected) {
  const more = useLabelMenu(board);
  const findRest = useBoardState(board, (s) => s.findRest);
  const shapes = board.selected;
  const isAlike = shapes.every((s) => isArea(s.kind) && s.name === shapes[0]!.name);
  const duplicate = () => {
    if (board.copy()) board.paste();
  };
  return (
    <Selected
      onDetails={onDetails}
      onRight={onRight}
      onDuplicate={board.selected.length ? duplicate : undefined}
      more={acts?.length ? [...acts, "line", ...more] : more}
    >
      {findRest && isAlike && (
        <IconButton icon={ScanSearch} label="Find the rest" size="md" onClick={findRest} />
      )}
    </Selected>
  );
}

/** What can be done with the selected labels. */
export function Selected({
  onDetails,
  onRight,
  onDuplicate,
  more,
  children,
}: {
  /** They are suggestions, and this says that they are right. */
  onRight?: () => void;
  onDetails?: () => void;
  onDuplicate?: () => void;
  more: MenuEntry[];
  /** What people do most with these labels, in place of hiding them. */
  children?: ReactNode;
}) {
  const session = useSession();
  const classes = useClasses();
  const numbers = useNumbers();
  const selected = useEditor((s) => s.selected);
  const labels = useEditor((s) => s.labels);
  const optionsOf = useClassOptions();
  const [isOpen, setOpen] = useState(false);
  const chosen = [...selected].flatMap((id) => labels.get(id) ?? []);
  const [first] = chosen;
  if (!first) return null;
  const owner = classes.get(first.class_id);
  const same = chosen.every((l) => l.class_id === first.class_id);
  const fitting = [...classes.values()].filter((c) =>
    chosen.every((l) => (c.kinds as string[]).includes(l.kind)),
  );
  const name =
    chosen.length > 1
      ? plural(chosen.length, "label")
      : `${owner?.name ?? "Label"} ${numbers.get(first.id) ?? ""}`;
  const hasDetails = same && !!owner?.attributes?.length && !!onDetails;
  const options = optionsOf(fitting);
  const reclass = (id: string) => session.reclass(selected, id);
  const trigger = (
    <Button
      variant="ghost"
      aria-label={`${name}, change the class`}
      className="min-w-0 shrink gap-2 px-2 text-ink"
    >
      {same && owner && <Swatch color={owner.color} />}
      <span className="min-w-0 truncate">{name}</span>
      <ChevronDown aria-hidden className="shrink-0 text-ink-3" />
    </Button>
  );
  return (
    <>
      <IconButton icon={X} label="Select nothing" size="md" onClick={() => session.select([])} />
      <span className="flex min-w-0 flex-1 justify-start">
        {options.length < SEARCH_FROM ? (
          <Menu
            trigger={trigger}
            items={options.map(({ value, label }) => ({
              label,
              checked: same && value === first.class_id,
              onSelect: () => reclass(value),
            }))}
          />
        ) : (
          <Popover
            open={isOpen}
            onOpenChange={setOpen}
            align="start"
            className="flex w-72 flex-col p-0"
            trigger={trigger}
          >
            <OptionList
              className="max-h-80"
              autoFocus={false}
              chosen={new Set(same ? [first.class_id] : [])}
              options={options}
              onPick={(id) => {
                reclass(id);
                setOpen(false);
              }}
            />
          </Popover>
        )}
      </span>
      {hasDetails && (
        <Button size="sm" className="shrink-0" onClick={onDetails}>
          Details
        </Button>
      )}
      {onRight &&
        (hasDetails ? (
          <IconButton
            icon={Check}
            label="This is right"
            size="md"
            variant="secondary"
            onClick={onRight}
          />
        ) : (
          <Button size="sm" icon={Check} onClick={onRight}>
            This is right
          </Button>
        ))}
      {!onRight && !hasDetails && onDuplicate && (
        <IconButton icon={Copy} label="Duplicate" size="md" onClick={onDuplicate} />
      )}
      {!onRight &&
        (children ?? (
          <IconButton icon={EyeOff} label="Hide" size="md" onClick={() => session.hide(selected)} />
        ))}
      <IconButton
        icon={Trash2}
        label="Delete"
        size="md"
        onClick={() => session.remove(chosen.map((l) => l.id))}
      />
      <Menu
        align="end"
        trigger={<IconButton icon={Ellipsis} label="More for this label" size="md" />}
        items={more}
      />
    </>
  );
}

/** Painting has two sides and a size, and they change all the time. */
function Painting({ board }: { board: Board }) {
  const session = useSession();
  const brush = useBoardState(board, (s) => s.brush);
  const next = useBoardState(board, (s) => s.buttons.finish);
  const canUndo = useEditor((s) => s.canUndo);
  const set = (part: Partial<typeof brush>) => board.set({ brush: { ...brush, ...part } });
  return (
    <>
      <IconButton
        icon={X}
        label="Stop painting"
        size="md"
        onClick={() => board.pickTool("select")}
      />
      <IconButton
        icon={Undo2}
        label="Undo the last stroke"
        size="md"
        disabled={!canUndo}
        onClick={() => session.undo()}
      />
      <Divider vertical />
      <ToolButton
        icon={Brush}
        label="Paint"
        active={!brush.erase}
        onClick={() => set({ erase: false })}
      />
      <ToolButton
        icon={Eraser}
        label="Erase"
        active={brush.erase}
        onClick={() => set({ erase: true })}
      />
      <span className="min-w-16 flex-1 px-2">
        <Slider
          aria-label="Size of the brush"
          min={4}
          max={120}
          step={1}
          value={Math.min(brush.size, 120)}
          onChange={(size) => set({ size })}
        />
      </span>
      {next && (
        <Button size="sm" onClick={() => board.press("finish")}>
          {next}
        </Button>
      )}
    </>
  );
}
