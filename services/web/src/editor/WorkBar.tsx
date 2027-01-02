/**
 * The bar below the work, the same in every editor. It shows one thing at a time, the one that
 * comes next: how to end what is half done, what can be said about what is selected, what is left
 * to check, or a model that can begin. It has a row of its own, so it covers nothing, and grows
 * over the work only where much is asked about a label.
 */
import { Check, Maximize, Minus, Plus, SlidersHorizontal, Sparkles, X } from "lucide-react";
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { cn } from "@/lib/cn";
import { listed, percent } from "@/lib/format";
import { Button, IconButton, Info, Kbd, Meter, Popover, Spinner, Tooltip } from "@/ui";
import { useEditor, useSession } from "./context";
import { useEditorActions, useSmall } from "./Frame";
import { linkHint, Told, useHint } from "./Hint";
import type { Finder } from "./panels/finder";
import { useToCheck, useToCheckKeys } from "./panels/toCheck";

/**
 * The row below the work, the only one with buttons: playing at the left where something lasts,
 * what comes next in the middle, and looking at the right. Where these have little room beside
 * each other, what comes next has a row above the others, also while it is empty: the work does not
 * move when something is selected.
 */
export function Strip({
  play,
  corner,
  children,
}: {
  play?: ReactNode;
  corner?: ReactNode;
  children?: ReactNode;
}) {
  const isShared = !!children && !!(play || corner);
  return (
    <div className="@container relative z-20 shrink-0">
      <div
        className={cn(
          "grid grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] grid-rows-[2.75rem] items-end gap-x-3 gap-y-1",
          isShared && "@max-[58rem]:grid-cols-[1fr_auto] @max-[58rem]:grid-rows-[2.75rem_2.75rem]",
        )}
      >
        <div className="flex h-11 items-center gap-0.5">{play}</div>
        <div
          className={cn(
            "flex min-w-0 justify-center",
            isShared && "@max-[58rem]:col-span-2 @max-[58rem]:col-start-1 @max-[58rem]:row-start-1",
          )}
        >
          {children}
        </div>
        <div className="flex h-11 items-center justify-end">{corner}</div>
      </div>
    </div>
  );
}

/**
 * What is at the right end of that row in every editor: all of it at once, zoom, and how things
 * look. With `shown`, such as "77%", the zoom is behind that, together with the looks.
 */
export function Corner({
  whole,
  zoom,
  between,
  shown,
  children,
}: {
  /** Says what F shows, such as "Whole picture". */
  whole?: string;
  zoom: { all?: () => void; in: () => void; out: () => void };
  /** Another way to zoom, between the two. */
  between?: ReactNode;
  shown?: string;
  /** How things look. */
  children?: ReactNode;
}) {
  const ways = (
    <>
      <IconButton icon={Minus} label="Zoom out" keys="-" onClick={zoom.out} />
      {between}
      <IconButton icon={Plus} label="Zoom in" keys="+" onClick={zoom.in} />
    </>
  );
  return (
    <>
      {whole && <IconButton icon={Maximize} label={whole} keys="f" onClick={zoom.all} />}
      {!shown && ways}
      {(shown || children) && (
        <Popover
          side="top"
          align="end"
          className="max-h-[70vh] w-68 space-y-4 overflow-y-auto"
          trigger={
            <Button
              variant="ghost"
              size="sm"
              aria-label={shown ? `View, ${shown}` : "View"}
              className="num gap-1.5 px-2 font-normal"
            >
              {shown}
              <SlidersHorizontal aria-hidden className={shown ? "size-3.5!" : "size-4"} />
            </Button>
          }
        >
          {shown && <div className="-mx-1.5 -mt-1.5 flex items-center gap-1">{ways}</div>}
          {children}
        </Popover>
      )}
    </>
  );
}

/** What floats in the middle of that row. What has no room in one line stands above it. */
export function Bar({
  ref,
  label,
  above,
  className,
  onKeyDown,
  children,
}: {
  ref?: Ref<HTMLDivElement>;
  label: string;
  above?: ReactNode;
  className?: string;
  /** Keys in its fields. */
  onKeyDown?: (event: KeyboardEvent) => void;
  children: ReactNode;
}) {
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      onKeyDown={onKeyDown}
      data-hint="" // messages keep clear of it
      className={cn(
        "flex max-w-full animate-fade flex-col rounded-[14px] bg-raised shadow-pop",
        className,
      )}
    >
      {above && (
        // What only may have something to say leaves no empty row.
        <div className="max-h-[44vh] overflow-y-auto border-b p-2.5 pb-2 has-[>:only-child:empty]:hidden">
          {above}
        </div>
      )}
      <div className="flex min-h-11 min-w-0 items-center gap-1 py-1 pr-1.25 pl-3">{children}</div>
    </div>
  );
}

export function WorkBar({
  doing,
  selected,
  finder = null,
  onCheck,
  otherwise,
  hint = "",
}: {
  /** Something is half done: how to go on, and how to end it. */
  doing?: ReactNode;
  /** What is selected. It brings its own Bar, see panels/Selected.tsx. */
  selected?: ReactNode;
  finder?: Finder | null;
  /** Goes to the first suggestion that is left. */
  onCheck?: () => void;
  /** What to offer while nothing else comes next. */
  otherwise?: ReactNode;
  /** How the tool in hand works, for people who see it for the first time. */
  hint?: string;
}) {
  const toCheck = useToCheck();
  useToCheckKeys(toCheck);
  const isSelected = useEditor((s) => s.selected.size > 0);
  const isEmpty = useEditor((s) => ![...s.labels.values()].some((l) => l.kind !== "answer"));
  const isLinking = useEditor((s) => s.linkMode !== null);
  const isReviewed = useEditor((s) => s.unchecked !== null);
  // Nobody has read what stood behind something else.
  const isFree = !isLinking && !doing && !isSelected && !toCheck.hasPlaces && !isReviewed;
  const said = useHint(isFree ? hint : "", false, true);
  if (isLinking)
    return (
      <Bar label="What you are doing">
        <Linking />
      </Bar>
    );
  if (doing) return <Bar label="What you are doing">{doing}</Bar>;
  if (isSelected && selected) return selected;
  if (finder?.progress != null)
    return (
      <Bar label="What a model does">
        <Finding finder={finder} />
      </Bar>
    );
  if (toCheck.hasPlaces)
    return (
      <Bar label="What is left to check">
        <ToCheck {...toCheck} onCheck={onCheck} />
      </Bar>
    );
  if (isReviewed)
    return (
      <Bar label="Review">
        <Accept>Checked</Accept>
      </Bar>
    );
  if (finder && (isEmpty || finder.message))
    return (
      <Bar
        label="What a model can do"
        className={cn(!finder.message && "bg-transparent shadow-none")}
      >
        <Find finder={finder} />
      </Bar>
    );
  return (
    <div
      data-hint={said ? "" : undefined} // messages keep clear of it
      className="flex h-11 min-w-0 items-center text-ink-2"
    >
      {said ? <Told text={said} /> : otherwise}
    </div>
  );
}

/** Labels are being linked: what to click next, and the way out. */
function Linking() {
  const session = useSession();
  const mode = useEditor((s) => s.linkMode);
  const begun = useEditor((s) => s.linking !== null);
  if (!mode) return null;
  return (
    <>
      <span className="mr-2 flex items-center gap-1 text-ink-2">
        {linkHint(mode, begun, "Click")}
        {mode === "pairs" && begun && <Info>Hold Shift to link it to several.</Info>}
      </span>
      {mode !== "pairs" && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => (mode === "same" ? session.startSame() : session.startLink())}
        >
          {mode === "same" ? "Begin another" : "Link more"}
          <Kbd keys={mode === "same" ? "shift+r" : "r"} className="pointer-coarse:hidden" />
        </Button>
      )}
      <Button size="sm" variant="ghost" onClick={() => session.stopLink()}>
        Stop
        <Kbd keys="escape" className="pointer-coarse:hidden" />
      </Button>
    </>
  );
}

/** A reviewer has looked at everything, so this is what comes next. */
export function Accept({ children }: { children: ReactNode }) {
  const { submit } = useEditorActions();
  const small = useSmall(); // the button is right below then
  return (
    <>
      <span role="status" className="mr-2 flex items-center gap-1.5 whitespace-nowrap text-ink-2">
        <Check className="size-4 text-good" aria-hidden />
        {children}
      </span>
      {!small && (
        <Button size="sm" variant="primary" onClick={() => void submit()}>
          Accept
          <Kbd keys="mod+enter" inverted className="pointer-coarse:hidden" />
        </Button>
      )}
    </>
  );
}

/** How many labels are left to check. One after the other, or all at once. */
export function ToCheck({
  count,
  hasPlaces,
  confirmAll,
  removeAll,
  onCheck,
  size = "sm",
  children,
}: ReturnType<typeof useToCheck> & {
  onCheck?: () => void;
  size?: "xs" | "sm";
  /** What goes on from one to the next, where that is not the button for it here. */
  children?: ReactNode;
}) {
  return (
    <>
      <span className="num mr-2 whitespace-nowrap text-ink-2">
        <b className="font-[640] text-ink">{count}</b> to check
      </span>
      {removeAll && (
        <Tooltip content="Remove all" keys={hasPlaces ? "shift+backspace" : undefined}>
          <Button size={size} variant="ghost" className="ml-auto" onClick={removeAll}>
            Remove all
          </Button>
        </Tooltip>
      )}
      <Tooltip content="Keep all" keys={hasPlaces ? "shift+enter" : undefined}>
        <Button
          size={size}
          variant={onCheck || children ? "ghost" : "secondary"}
          className={cn(!removeAll && "ml-auto")}
          onClick={confirmAll}
        >
          Keep all
        </Button>
      </Tooltip>
      {onCheck && (
        <Button size="sm" variant="primary" className="ml-1" onClick={onCheck}>
          Check
          <Kbd keys="enter" inverted className="pointer-coarse:hidden" />
        </Button>
      )}
      {children}
    </>
  );
}

/** A model goes through something long, while people work. */
export function Finding({ finder }: { finder: Finder }) {
  const { doing, name, progress, stop } = finder;
  return (
    <>
      <span role="status" className="mr-2 whitespace-nowrap text-ink-2">
        {doing ?? name.replace(/^Find( and follow)?/, "Finding")}
      </span>
      <Meter value={progress ?? 0} />
      <span className="num w-9 text-right text-ink-3">{percent(progress ?? 0)}</span>
      <IconButton icon={X} label="Stop" size="sm" onClick={stop} />
    </>
  );
}

/** Nothing is marked yet, and a model can begin. */
function Find({ finder }: { finder: Finder }) {
  const { name, about, limits, unknown, isBusy, message, run } = finder;
  return (
    <>
      {message ? (
        <span role="status" className={cn("mr-2", message.tone === "bad" && "text-bad")}>
          {message.text}
        </span>
      ) : null}
      <Tooltip content={`${about} ${limits}`} keys="shift+g">
        <Button size="sm" variant="primary" disabled={isBusy} onClick={run}>
          {isBusy ? <Spinner /> : <Sparkles aria-hidden />}
          {name}
        </Button>
      </Tooltip>
      {!message && unknown.length > 0 && (
        <Info className="ml-1">It does not know {listed(unknown)}.</Info>
      )}
    </>
  );
}

/** Says that what is selected is right, and goes on. */
export function Right({
  onRight,
  keys = "enter",
  children = "Keep",
}: {
  onRight: () => void;
  keys?: string | null;
  children?: string;
}) {
  return (
    <Button size="sm" variant="primary" icon={Check} className="ml-1" onClick={onRight}>
      {children}
      {keys && <Kbd keys={keys} inverted className="pointer-coarse:hidden" />}
    </Button>
  );
}
