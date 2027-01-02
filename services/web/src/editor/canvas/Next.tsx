/**
 * What comes next while people draw on a picture, for the bar below it: how to go on with what is
 * half drawn, the brush, or what can be said and done about what is selected.
 */
import { Undo2, X } from "lucide-react";
import type { ReactNode } from "react";
import { Button, IconButton, Kbd, type MenuEntry, Segmented, Slider, Tooltip } from "@/ui";
import { useEditor, useSession } from "../context";
import { linkHint, useHint } from "../Hint";
import type { AttributeStore } from "../panels/Attributes";
import type { Finder } from "../panels/finder";
import { Selected } from "../panels/Selected";
import { WorkBar } from "../WorkBar";
import type { Board } from "./board";
import { useBoardState } from "./Canvas";
import { ShapeActions, useLabelMenu } from "./ShapeActions";

export function BoardNext({
  board,
  more = [],
  actions,
  otherwise,
  ...rest
}: {
  board: Board;
  finder?: Finder | null;
  /** Says that the selected suggestions are right, see useRight. */
  onRight?: () => void;
  onCheck?: () => void;
  onDelete?: () => void;
  attributes?: AttributeStore;
  keys?: "alt";
  /** What only this editor asks or says about a label. */
  above?: ReactNode;
  /** A few words beside the name of what is selected. */
  note?: ReactNode;
  /** What people do most with the selected labels, in only this editor. */
  actions?: ReactNode;
  /** What they do now and then, before everything that can be done with shapes. */
  more?: MenuEntry[];
  /** What to offer while nothing else comes next. */
  otherwise?: ReactNode;
}) {
  const { finder, onCheck, above, ...selected } = rest;
  const readOnly = useEditor((s) => s.readOnly);
  const isLinking = useEditor((s) => s.linkMode !== null);
  const isSelected = useEditor((s) => s.selected.size > 0);
  const busy = useBoardState(board, (s) => s.busy);
  const alt = useBoardState(board, (s) => s.alt);
  const skip = useBoardState(board, (s) => s.buttons.skip);
  const tool = useBoardState(board, (s) => s.tool);
  const touch = useBoardState(board, (s) => s.touch);
  const hint = useBoardState(board, (s) => s.hint);
  const menu = useLabelMenu(board);
  // With a mouse a box is one drag, and the bar stays as it is meanwhile.
  const isOneDrag = !touch && (tool === "box" || tool === "table");
  const isDrawing = !isOneDrag && (busy || alt || !!skip);
  const paints = tool === "brush";
  // How to change a shape is said once, when somebody selects the first one of its kind.
  const how = useHint(tool === "select" && !touch ? hint : "", false, true);
  let doing: ReactNode;
  if (readOnly) doing = null;
  else if (isLinking) doing = <Linking />;
  else if (isDrawing) doing = <Drawing board={board} />;
  else if (paints && !isSelected) doing = <Painting board={board} />;
  return (
    <WorkBar
      doing={doing}
      finder={finder}
      onCheck={onCheck}
      otherwise={otherwise}
      hint={busy ? "" : hint}
      selected={
        <Selected
          {...selected}
          above={
            (how || above) && (
              <>
                {how && <p className="px-0.5 text-ink-2">{how}</p>}
                {above}
              </>
            )
          }
          isBusy={paints}
          actions={
            paints ? (
              <Painting board={board} />
            ) : (
              <>
                {actions}
                <ShapeActions board={board} />
              </>
            )
          }
          more={more.length ? [...more, "line", ...menu] : menu}
        />
      }
    />
  );
}

/** What is half drawn: the keys that make sense now, as buttons. */
export function Drawing({ board }: { board: Board }) {
  const { finish, skip, alt } = useBoardState(board, (s) => s.buttons);
  const isAlt = useBoardState(board, (s) => s.alt);
  const busy = useBoardState(board, (s) => s.busy);
  const hint = useBoardState(board, (s) => s.hint);
  return (
    <>
      <span className="mr-2 min-w-0 truncate text-ink-2">{hint}</span>
      <span className="flex-1" />
      {busy && (
        <IconButton
          icon={Undo2}
          label="Take back the last step"
          keys="backspace"
          onClick={() => board.back()}
        />
      )}
      <IconButton icon={X} label="Cancel" keys="escape" onClick={() => board.dismiss()} />
      {alt && (
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={isAlt}
          className="aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
          onClick={() => board.store.setState({ alt: !isAlt })}
        >
          {alt}
          <Kbd keys="alt" className="pointer-coarse:hidden" />
        </Button>
      )}
      {skip && (
        <Button size="sm" variant="ghost" onClick={() => board.press("skip")}>
          {skip}
          <Kbd keys="tab" className="pointer-coarse:hidden" />
        </Button>
      )}
      {finish && (
        <Button size="sm" variant="primary" className="ml-1" onClick={() => board.press("finish")}>
          {finish}
          <Kbd keys="enter" inverted className="pointer-coarse:hidden" />
        </Button>
      )}
    </>
  );
}

/** Painting has two sides and a size, and they change all the time. */
export function Painting({ board }: { board: Board }) {
  const brush = useBoardState(board, (s) => s.brush);
  const next = useBoardState(board, (s) => s.buttons.finish);
  const hint = useBoardState(board, (s) => s.hint);
  const set = (part: Partial<typeof brush>) => board.set({ brush: { ...brush, ...part } });
  return (
    <>
      {hint && <span className="mr-2 min-w-0 truncate text-ink-2">{hint}</span>}
      <Segmented
        aria-label="What the brush does"
        size="sm"
        value={brush.erase ? "erase" : "paint"}
        onChange={(value) => set({ erase: value === "erase" })}
        options={[
          { value: "paint", label: "Paint" },
          { value: "erase", label: "Erase", title: "Or hold Alt while you paint" },
        ]}
      />
      <Tooltip content="Size of the brush: [ makes it smaller, ] larger">
        <span className="flex w-36 items-center gap-2.5 px-2">
          <Slider
            aria-label="Size of the brush"
            min={2}
            max={200}
            step={1}
            value={Math.min(brush.size, 200)}
            onChange={(size) => set({ size })}
          />
          <span className="num w-7 text-right text-caption text-ink-3">{brush.size}</span>
        </span>
      </Tooltip>
      {next && (
        <Button size="sm" onClick={() => board.press("finish")}>
          {next}
          <Kbd keys="enter" className="pointer-coarse:hidden" />
        </Button>
      )}
    </>
  );
}

/** Labels are being linked: what to click next, and the way out. */
export function Linking() {
  const session = useSession();
  const mode = useEditor((s) => s.linkMode);
  const begun = useEditor((s) => s.linking !== null);
  if (!mode) return null;
  return (
    <>
      <span className="mr-2 text-ink-2">{linkHint(mode, begun, "Click")}</span>
      <Button size="sm" variant="ghost" onClick={() => session.stopLink()}>
        Stop
        <Kbd keys="escape" className="pointer-coarse:hidden" />
      </Button>
    </>
  );
}
