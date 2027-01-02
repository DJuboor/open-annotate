/**
 * The frame around every editor. On a wide screen the work has nearly all of it: the tools stand at
 * its left, the cards with classes and questions at its right, one line with saving and finishing
 * above, and below it the bar with what comes next. On a phone the work fills the screen, the tools
 * are a strip below it, and the cards are a sheet that people drag up, with the button that
 * finishes the task at its foot. An editor fills the slots.
 */
import {
  ArrowLeft,
  BookOpen,
  Check,
  CloudOff,
  Ellipsis,
  Grid2x2,
  History as HistoryIcon,
  ImagePlus,
  Keyboard,
  LoaderCircle,
  type LucideIcon,
  MessageSquare,
  Redo2,
  SkipBack,
  SkipForward,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useNavigate, useSearchParams } from "react-router";
import type { Permission } from "@/api/client";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { isLastInField, useShortcuts } from "@/lib/shortcuts";
import { ShortcutHelp, showShortcuts } from "@/shell/ShortcutHelp";
import {
  BottomSheet,
  Button,
  Dialog,
  Field,
  IconButton,
  ItemName,
  Menu,
  messageOf,
  Notice,
  type SheetSize,
  StateLabel,
  Textarea,
  TextButton,
  Tooltip,
  toastError,
} from "@/ui";
import { EditorActionsProvider, useEditorActions } from "./actions";
import { PEEK } from "./canvas/Thumb";
import { useEditor, useMissing, useOutdated, useSession } from "./context";
import { whyNoGrid } from "./grid/fit";
import { forgetDone, JustDone, useDoneHere } from "./JustDone";
import { AboutStrip } from "./panels/About";
import { Comments } from "./panels/Comments";
import { askAboutExample, Example } from "./panels/Example";
import { History } from "./panels/History";
import { Instructions, useInstructions } from "./panels/Instructions";
import { CARD } from "./panels/Section";
import { useToCheck } from "./panels/toCheck";
import { hasClass } from "./required";
import { useCounts, useIsReviewing, useReview } from "./review/hooks";
import { ReviewBar } from "./review/ReviewBar";
import { SendBack } from "./SendBack";
import { useNewAnswer, useSeen } from "./seenAnswers";
import type { EditorState, SaveState } from "./session";
import { nameOfWork, useSpoken } from "./spoken";
import { Strip } from "./WorkBar";

export { type EditorActions, EditorActionsProvider, useEditorActions } from "./actions";

/** Too low for anything above or below the work: a phone held sideways, or a laptop at 200%. */
const SIDEWAYS = "(max-height: 500px) and (min-width: 600px)";
export const SMALL = `(max-width: 767.98px), ${SIDEWAYS}`;

/** Whether tools and labels are at the lower edge, and not at the sides. */
export function useSmall(): boolean {
  const trial = use(EditorActionsProvider)?.trial;
  return useMedia(SMALL) && !trial;
}

export interface First {
  label: string;
  /** Why it cannot be done yet. */
  wait?: string;
  run: () => void;
}

interface Slots {
  /** The column at the left: what people draw with, and below that the button for models. */
  tools?: ReactNode;
  /** In the top bar: what people need all the time while they look, such as the window of a scan. */
  bar?: ReactNode;
  /** The left end of the row below the work, where something lasts: play, the time, the speed. */
  play?: ReactNode;
  /** The middle of that row: what comes next. See WorkBar.tsx. */
  next?: ReactNode;
  /** The right end of that row: zoom, and how things look. */
  corner?: ReactNode;
  /** The cards at the right. Without any the work gets the whole width. */
  panel?: ReactNode;
  /** Below the work: a timeline. A phone has a short one there. */
  bottom?: ReactNode;
  /** On a phone, what the thumb works with, in place of tools and bar. It can open the panel. */
  thumb?: (openPanel: () => void) => ReactNode;
  /** On a phone, how many pixels of the panel show while people work. */
  peek?: number;
  /** What comes before submitting, in place of its button, such as the next message of a conversation. */
  first?: First;
  /** The panel has the button that finishes the task: a FinishHere, in place of the top bar. */
  finishesInPanel?: boolean;
  children: ReactNode;
}

export function EditorFrame({ panelWidth = 272, ...slots }: Slots & { panelWidth?: number }) {
  const session = useSession();
  useSpoken();
  const { trial } = useEditorActions();
  const small = useSmall();
  const [params] = useSearchParams();
  // An answer on the first page leads to the comments.
  const [aside, setAside] = useState<Aside | null>(params.has("comments") ? "comments" : null);
  const { task, comments } = useEditor((s) => s.workspace);
  useSeen(task.id, comments);
  const isReviewing = useIsReviewing();
  const instructions = useInstructions();
  const toggle = (which: Aside) => setAside(aside === which ? null : which);
  // The keys are for the question that was left open now, and not for the text somebody typed in.
  // Before the effects of the panels, one of which may put the caret into a field.
  const reminded = useEditor((s) => s.reminded);
  useLayoutEffect(() => {
    const field = document.activeElement;
    if (reminded && field?.matches("textarea, input")) (field as HTMLElement).blur();
  }, [reminded]);
  // An answer can put the caret into the next field, and is still what somebody did last.
  const steps = { group: "Editing", repeat: true, inFields: true, when: () => !isLastInField() };
  useShortcuts([
    { ...steps, keys: "mod+z", label: "Undo", run: () => session.undo() },
    { ...steps, keys: ["shift+mod+z", "mod+y"], label: "Redo", run: () => session.redo() },
    {
      keys: "mod+s",
      label: "Save now",
      group: "Editing",
      inFields: true,
      run: () => void session.flush(),
    },
    {
      // Out of a field, where the keys of the editor would be typed.
      keys: "escape",
      inFields: true,
      when: (e) => (e.target as Element).matches("input, textarea"),
      run: (e) => (e.target as HTMLElement).blur(),
    },
  ]);
  useShortcuts(
    [
      { keys: "shift+i", label: "Instructions", group: "Task", run: instructions.toggle },
      { keys: "shift+c", label: "Comments", group: "Task", run: () => toggle("comments") },
    ],
    !trial,
  );
  if (trial) return <Trial layout={trial} panelWidth={panelWidth} {...slots} />;
  const frame = {
    ...slots,
    ...(isReviewing && { next: <ReviewBar />, thumb: () => <ReviewBar /> }),
    aside,
    onAside: toggle,
    panel: aside ? <Beside which={aside} onClose={() => setAside(null)} /> : slots.panel,
  };
  return (
    <div
      data-work
      className="flex h-dvh min-w-0 flex-col bg-ground pt-[env(safe-area-inset-top)] text-small"
    >
      {small ? <Small {...frame} /> : <Wide {...frame} panelWidth={panelWidth} />}
      <Example />
      <ShortcutHelp />
    </div>
  );
}

/** Kinds of files whose editor can take a picture of what it shows. */
const PICTURED = new Set(["image", "video", "document", "volume"]);

/** What takes the place of the panel for a while: talking about the task, or what happened to it. */
type Aside = "comments" | "history";
type Frame = Slots & { aside: Aside | null; onAside: (which: Aside) => void };

function Beside({ which, onClose }: { which: Aside; onClose: () => void }) {
  return (
    <div className={cn(CARD, "flex-1")}>
      {which === "comments" ? <Comments onClose={onClose} /> : <History onClose={onClose} />}
    </div>
  );
}

function Wide({
  tools,
  bar,
  play,
  next,
  corner,
  panel,
  bottom,
  first,
  finishesInPanel,
  children,
  panelWidth,
  aside,
  onAside,
}: Frame & { panelWidth: number }) {
  const readOnly = useEditor((s) => s.readOnly);
  const isBelow = finishesInPanel && !!panel;
  return (
    <>
      <TopBar
        aside={aside}
        onAside={onAside}
        bar={bar}
        finish={isBelow ? null : <Finish first={first} />}
      />
      <Banner aside={aside} />
      <div className="flex min-h-0 flex-1 gap-2.5 px-2.5 pb-2.5">
        {tools && !readOnly && (
          <div className="scroll-x -mr-1 flex w-10 shrink-0 flex-col items-center gap-0.5 overflow-y-auto empty:hidden">
            {tools}
          </div>
        )}
        <main className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="relative flex min-h-0 flex-1 flex-col gap-2">
            <AboutStrip />
            <Work className="flex-1 rounded-md shadow-card">{children}</Work>
            <Instructions />
          </div>
          {(play || corner || next) && (
            <Strip play={play} corner={corner}>
              {next}
            </Strip>
          )}
          {bottom && (
            <div className="flex shrink-0 flex-col overflow-hidden rounded-md bg-surface shadow-card">
              {bottom}
            </div>
          )}
        </main>
        {panel && (
          <SidePanel width={panelWidth}>
            {panel}
            {/* Comments and history take the place of the card that has it. */}
            {isBelow && aside && (
              <div className={cn(CARD, "shrink-0 empty:hidden *:border-t-0")}>
                <Finish wide first={first} />
              </div>
            )}
          </SidePanel>
        )}
      </div>
    </>
  );
}

/**
 * The middle, with what is labeled. The focus comes here with every task, so that a screen reader
 * says which one it is, unless the editor put it into a field.
 */
function Work({ className, children }: { className: string; children: ReactNode }) {
  const name = useEditor((s) => nameOfWork(s.workspace.item));
  const work = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) work.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={work}
      role="group"
      aria-label={name}
      tabIndex={-1}
      className={cn("relative min-h-0 overflow-hidden bg-canvas outline-none", className)}
    >
      {children}
    </div>
  );
}

/** Pixels of a screen of which the keyboard of a phone took its part. */
const LOW = 500;

/** The field in a part of the page in which somebody writes, while the keyboard leaves little room. */
function useWriting(root: RefObject<HTMLElement | null>): Element | null {
  const [field, setField] = useState<Element | null>(null);
  const isTouch = useMedia("(pointer: coarse)"); // a low window of a laptop keeps its buttons
  useEffect(() => {
    if (!isTouch) return;
    const screen = window.visualViewport ?? window;
    const look = () => {
      const { activeElement: at } = document;
      const isLow = (window.visualViewport?.height ?? window.innerHeight) < LOW;
      const isField = at?.matches("textarea, input:not([type=range], [type=checkbox])");
      const found = isLow && isField && root.current?.contains(at) ? at : null;
      if (found) setField(found);
      return found;
    };
    const resized = () => look() ?? setField(null);
    // Nothing moves before a tap has ended: its button is where the finger is.
    const left = () => setTimeout(resized, 300); // ms
    document.addEventListener("focusin", look);
    document.addEventListener("focusout", left);
    screen.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("focusin", look);
      document.removeEventListener("focusout", left);
      screen.removeEventListener("resize", resized);
    };
  }, [root, isTouch]);
  // Also when the keyboard goes, so that what somebody wrote does not get lost below the edge.
  useEffect(() => {
    if (!field) return;
    const show = () => field.scrollIntoView({ block: "center" });
    const soon = requestAnimationFrame(show);
    return () => {
      cancelAnimationFrame(soon);
      requestAnimationFrame(show);
    };
  }, [field]);
  return field;
}

/** How far people pulled the panel up in each project. It stays so for the tasks that follow. */
const pulled = new Map<string, SheetSize>();

function Small({ tools, bar, panel, bottom, thumb, peek, first, children, aside, ...rest }: Frame) {
  const { onAside, finishesInPanel } = rest;
  const readOnly = useEditor((s) => s.readOnly);
  const sideways = useMedia(SIDEWAYS);
  const { classes, questions } = useEditor((s) => s.workspace.label_schema);
  // Beside the work the height is for the questions. Without any, it is for the work.
  const under = sideways && !!questions?.length && bottom;
  const projectId = useEditor((s) => s.workspace.project.id);
  const { review } = useSession();
  // Where there is only something to answer, the answers are what people came for. In a review the
  // bar above the sheet says what they were.
  const [size, setSize] = useState<SheetSize>(() =>
    review
      ? "peek"
      : (pulled.get(projectId) ??
        (questions?.length && !classes?.length && peek === undefined ? "half" : "peek")),
  );
  const pull = (to: SheetSize) => {
    setSize(to);
    // The next task has to be seen before anything about it can be said.
    if (!aside && !review) pulled.set(projectId, to === "full" ? "half" : to);
  };
  const isByHand = useReview((s) => s.editing && review?.dispute?.about === "answer");
  useLayoutEffect(() => {
    if (!isByHand) return;
    setSize("half");
    return () => setSize("peek");
  }, [isByHand]);
  // Comments take the whole height. When they are closed, the work is seen again as before.
  const isBeside = !!aside;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the size it had when they were opened
  useLayoutEffect(() => {
    if (isBeside) return () => setSize(size);
  }, [isBeside]);
  useLayoutEffect(() => {
    if (aside) setSize(aside === "comments" ? "full" : "half");
  }, [aside]);
  // What is missing when somebody submits is mostly in the sheet.
  const reminded = useEditor((s) => s.reminded);
  useEffect(() => {
    if (reminded) setSize((now) => (now === "peek" ? "half" : now));
  }, [reminded]);
  // While somebody writes, the room is for the field and for what they write about.
  const main = useRef<HTMLElement>(null);
  const lower = useRef<HTMLDivElement>(null);
  const field = useWriting(main);
  const isBelow = !!field && !!lower.current?.contains(field);
  const finish = (
    <div className={cn(field && "hidden")}>
      <Finish wide first={first} />
    </div>
  );
  return (
    <>
      <div className={cn("contents", field && "hidden")}>
        <TopBar aside={aside} onAside={onAside} />
        <Banner aside={aside} />
        <AboutStrip />
      </div>
      {/* Held sideways, everything but the work is a column at its right. The parts stay the same,
          so turning the phone starts nothing anew. */}
      <main
        ref={main}
        className={sideways ? "flex min-h-0 flex-1 pl-[env(safe-area-inset-left)]" : "contents"}
      >
        <div className={sideways ? "flex min-w-0 flex-1 flex-col" : "contents"}>
          <Work className="min-w-0 flex-1">
            {children}
            <Instructions />
          </Work>
          {under}
        </div>
        <div
          ref={lower}
          className={cn(
            "flex shrink-0 flex-col",
            field && !isBelow && "hidden",
            sideways ? "w-88 pr-[env(safe-area-inset-right)]" : "justify-end",
            // As high as the panel, so that the work above it can be seen as a whole. The tools lie
            // behind it. It takes the room once the panel is there, and gives it back at once.
            !sideways &&
              panel &&
              size !== "peek" &&
              "min-h-[54dvh] bg-canvas transition-[min-height] delay-400 duration-0",
          )}
        >
          {/* The field may be one of these. */}
          <div className={cn("contents", field && "not-has-[:focus]:hidden")}>
            {!under && bottom}
            {thumb?.(() => setSize("half"))}
            {!thumb && ((tools && !readOnly) || bar) && (
              <div className="scroll-x flex h-13 shrink-0 items-center gap-1 px-2 [&>*]:shrink-0">
                {!readOnly && tools}
                {!readOnly && tools && bar && <Divider />}
                {bar}
              </div>
            )}
          </div>
          {panel && sideways ? (
            <>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-t-md bg-raised">
                {panel}
              </div>
              <div className="bg-raised">{finish}</div>
            </>
          ) : panel ? (
            <BottomSheet
              label={aside ? `the ${aside}` : "the labels"}
              size={field && size === "peek" ? "half" : size}
              onSize={pull}
              peek={aside ? undefined : review ? PEEK : peek}
              isLed={finishesInPanel && !review}
              footer={finish}
            >
              {panel}
            </BottomSheet>
          ) : (
            <div className="mt-auto bg-raised pb-[env(safe-area-inset-bottom)]">{finish}</div>
          )}
        </div>
      </main>
    </>
  );
}

/** Only the work and its panel: there is no task to submit, skip or comment on. */
function Trial({
  layout,
  tools,
  bar,
  play,
  next,
  corner,
  panel,
  bottom,
  children,
  panelWidth,
}: Slots & { layout: "stacked" | "beside"; panelWidth: number }) {
  const stacked = layout === "stacked";
  return (
    <div
      className={cn(
        "flex h-full min-h-0 min-w-0 gap-2 bg-ground p-2 text-small",
        stacked && "flex-col",
      )}
    >
      <div className="flex min-h-0 min-w-0 flex-1 gap-1">
        {tools && (
          <div className="scroll-x flex w-10 shrink-0 flex-col items-center gap-0.5 overflow-y-auto empty:hidden">
            {tools}
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {bar && (
            <div className="scroll-x flex h-9 shrink-0 items-center justify-center gap-0.5 empty:hidden">
              {bar}
            </div>
          )}
          <div className="relative min-h-0 flex-1 overflow-hidden rounded-md bg-canvas">
            {children}
          </div>
          {(play || corner || next) && (
            <Strip play={play} corner={corner}>
              {next}
            </Strip>
          )}
          {bottom}
        </div>
      </div>
      {panel && (
        <div
          data-cards
          className={cn(
            "-m-px flex min-h-0 flex-col gap-2 overflow-y-auto p-px",
            "shrink-0",
            stacked ? "max-h-[44%]" : "max-w-1/2",
          )}
          style={stacked ? undefined : { width: panelWidth }}
        >
          {panel}
        </div>
      )}
    </div>
  );
}

const WIDTH = "oa-panel-width";

/** The cards at the right. Their left edge can be dragged; the width is remembered. */
function SidePanel({ width: wanted, children }: { width: number; children: ReactNode }) {
  // On a laptop the work needs the room more.
  const usual = Math.min(wanted, Math.max(368, Math.round(window.innerWidth * 0.32)));
  const kept = `${WIDTH}-${wanted}`;
  const [width, setWidth] = useState(() => Number(localStorage.getItem(kept)) || usual);
  const start = useRef<{ x: number; width: number } | null>(null);
  const move = (e: ReactPointerEvent) => {
    if (!start.current) return;
    setWidth(
      Math.max(
        232,
        Math.min(window.innerWidth * 0.6, start.current.width + start.current.x - e.clientX),
      ),
    );
  };
  return (
    <aside className="relative flex shrink-0 flex-col" style={{ width }}>
      <div
        aria-hidden
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { x: e.clientX, width };
        }}
        onPointerMove={move}
        onPointerUp={() => {
          start.current = null;
          localStorage.setItem(kept, String(Math.round(width)));
        }}
        onDoubleClick={() => setWidth(usual)}
        className="group -left-2.5 absolute inset-y-4 z-10 grid w-2.5 cursor-col-resize place-items-center"
      >
        <span className="h-10 w-1 rounded-full transition-colors group-hover:bg-ink-4" />
      </div>
      {/* A card that is too long scrolls by itself. The whole only does where not even that helps.
          A pixel around it is for the shadows. */}
      <div
        data-cards
        className="-m-px flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden p-px"
      >
        {children}
      </div>
    </aside>
  );
}

const SAVES: Record<SaveState, { icon: LucideIcon; text: string; look?: string }> = {
  saved: { icon: Check, text: "Saved" },
  unsaved: { icon: LoaderCircle, text: "Saving", look: "[&_svg]:opacity-40" },
  saving: { icon: LoaderCircle, text: "Saving", look: "[&_svg]:animate-spin" },
  offline: {
    icon: CloudOff,
    text: "Offline",
    look: "bg-warn-soft px-2 font-[560] text-warn",
  },
  refused: {
    icon: TriangleAlert,
    text: "Not saved",
    look: "bg-bad-soft px-2 font-[560] text-bad",
  },
  lost: {
    icon: TriangleAlert,
    text: "Not saved",
    look: "bg-bad-soft px-2 font-[560] text-bad",
  },
};

/** Whether the server has everything. Always the truth, never a hope. */
function SaveStatus({ className }: { className?: string }) {
  const session = useSession();
  const done = useDoneHere();
  // Whoever goes on working does not want the one before back any more.
  useEffect(
    () => session.store.subscribe((now, before) => now.labels !== before.labels && forgetDone()),
    [session],
  );
  const save = useEditor((s) => s.save);
  const error = useEditor((s) => s.saveError);
  const joined = useEditor((s) => s.joined);
  const { icon: Icon, text, look } = SAVES[save];
  const more =
    save === "offline"
      ? "Kept in this browser until the server answers. Go on working"
      : error?.message;
  if (done && save === "saved") return <JustDone />;
  return (
    <Tooltip
      content={
        more ?? (save === "saved" && joined ? "Saved, with what you did in another tab" : text)
      }
    >
      <button
        type="button"
        onClick={() => void session.flush()}
        aria-live="polite"
        data-save={save}
        className={cn(
          "flex min-w-0 items-center gap-1 whitespace-nowrap rounded-xs text-caption text-ink-3 transition-colors",
          look,
          className,
        )}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        {/* A sign is enough while all is well. */}
        <span className={cn("truncate", !look?.includes("bg-") && "sr-only")}>{text}</span>
      </button>
    </Tooltip>
  );
}

/** Whether this has a known answer. Only somebody who looks at the task, not at work, gets to know. */
const useIsGold = () =>
  useEditor((s) => s.workspace.others.some((o) => o.assignment_id === s.workspace.task.id));

function TopBar({
  bar,
  finish,
  aside,
  onAside,
}: {
  bar?: ReactNode;
  /**
   * Left out on a phone, where it is at the lower edge and what is used less is in a menu. null
   * where it stands below the questions.
   */
  finish?: ReactNode;
  aside: Aside | null;
  onAside: (which: Aside) => void;
}) {
  const session = useSession();
  const actions = useEditorActions();
  const { item, project, task, work, label_schema } = useEditor((s) => s.workspace);
  const go = useNavigate();
  const comments = useEditor((s) => s.workspace.comments.filter((c) => !c.resolved_at).length);
  const { readOnly, canUndo, canRedo } = {
    readOnly: useEditor((s) => s.readOnly),
    canUndo: useEditor((s) => s.canUndo),
    canRedo: useEditor((s) => s.canRedo),
  };
  const isLost = useEditor((s) => s.save === "lost"); // where it stands now is said below
  const isWide = finish !== undefined;
  const instructions = useInstructions();
  const isGold = useIsGold();
  const hasGrid =
    !readOnly &&
    work?.stage === "annotate" &&
    !whyNoGrid({ modality: item.modality, label_schema });
  // This task may be finished there, and nobody wants to go back to it then.
  const openGrid = () => go(`/projects/${project.id}/grid`, { replace: true });
  return (
    <header className="flex h-13 shrink-0 items-center gap-2 px-2.5 max-md:h-14 max-md:gap-1 max-md:px-1.5">
      {actions.leave && <IconButton icon={ArrowLeft} label="Leave" onClick={actions.leave} />}
      <div
        className={cn(
          // On a phone, words that do not fit beside the name go below it.
          "flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 md:flex-nowrap",
          !actions.leave && "pl-2.5",
        )}
      >
        <h1 className="min-w-0 max-w-[calc(100%-1.5rem)] font-[600] text-body leading-5 md:max-w-[60%] md:shrink-0">
          <ItemName name={item.key} />
        </h1>
        <div className="flex min-w-0 items-center gap-2 text-caption text-ink-3 leading-4">
          <p className="min-w-0 truncate max-md:hidden">
            {project.name}
            {work?.stage === "review" && " · Review"}
          </p>
          {!readOnly ? (
            <SaveStatus />
          ) : isGold ? (
            <span>Gold task</span>
          ) : work && work.state in FINISHED ? (
            <span>
              {work.state === "skipped"
                ? "You skipped this"
                : work.stage === "review"
                  ? "You accepted this"
                  : "You submitted this"}
            </span>
          ) : (
            !isLost && <StateLabel state={task.state} className="text-caption [&_svg]:size-3.5" />
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-1">
        {!readOnly && (
          <>
            <IconButton
              icon={Undo2}
              label="Undo"
              keys="mod+z"
              // Its place stays free, so that nothing moves with the first label.
              className={cn(!canUndo && !canRedo && "invisible")}
              disabled={!canUndo}
              onClick={() => session.undo()}
            />
            <IconButton
              icon={Redo2}
              label="Redo"
              keys="shift+mod+z"
              className={cn(!canRedo && "invisible")}
              disabled={!canRedo}
              onClick={() => session.redo()}
            />
          </>
        )}
        {bar}
        {isWide && (
          <>
            {project.instructions && (
              <IconButton
                icon={BookOpen}
                label="Instructions"
                keys="shift+i"
                pressed={instructions.isOpen}
                onClick={instructions.toggle}
              />
            )}
            <span className="relative">
              <IconButton
                icon={MessageSquare}
                label="Comments"
                keys="shift+c"
                pressed={aside === "comments"}
                onClick={() => onAside("comments")}
              />
              <Count of={comments} />
            </span>
          </>
        )}
        <span className="relative">
          <Menu
            trigger={
              <Button variant="ghost" size="sm" aria-label="More" className="w-9 px-0 max-md:w-10">
                <Ellipsis aria-hidden />
              </Button>
            }
            items={[
              !isWide && {
                label: aside === "comments" ? "Close comments" : "Comments",
                icon: MessageSquare,
                onSelect: () => onAside("comments"),
              },
              !isWide &&
                !!project.instructions && {
                  label: "Instructions",
                  icon: BookOpen,
                  onSelect: instructions.toggle,
                },
              actions.permissions.includes("project.read") && {
                label: aside === "history" ? "Close history" : "History",
                icon: HistoryIcon,
                onSelect: () => onAside("history"),
              },
              actions.permissions.includes("project.manage") &&
                PICTURED.has(item.modality) && {
                  label: "Add to instructions",
                  icon: ImagePlus,
                  onSelect: () => void askAboutExample(session),
                },
              { label: "Keyboard shortcuts", icon: Keyboard, keys: "?", onSelect: showShortcuts },
              hasGrid && { label: "Many at once", icon: Grid2x2, onSelect: openGrid },
            ]}
          />
          {!isWide && <Count of={comments} />}
        </span>
        {finish}
      </div>
    </header>
  );
}

const Count = ({ of }: { of: number }) =>
  of > 0 && (
    <span className="num pointer-events-none absolute top-0 right-0 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 font-[680] text-[0.625rem] text-on-accent">
      {of}
    </span>
  );

const BEFORE = "shift+mod+enter";
/** Skips a task, or sends the labels of somebody back: both instead of Cmd+Enter, with a reason. */
const INSTEAD = "shift+s";
const FINISHED = { submitted: true, skipped: true };

/** The same at the foot of a card with questions. A phone has it below its sheet. */
export function FinishHere({ first }: { first?: First }) {
  const { trial } = useEditorActions();
  return useSmall() || trial ? null : <Finish wide first={first} />;
}

/** The one thing to do next: submit, accept, or take the task. */
function Finish({ wide, first }: { wide?: boolean; first?: First }) {
  const actions = useEditorActions();
  const { task, project, work, can_change } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const isGone = useEditor(
    (s) => s.save === "lost" && (s.saveError?.status === 404 || !!doneElsewhere(s)),
  );
  const missing = useMissing().length;
  const session = useSession();
  const small = useSmall();
  const isByHand = useReview((s) => s.editing);
  const { open, most } = useCounts();
  const { hasPlaces } = useToCheck();
  const unchecked = useEditor(
    (s) => s.unchecked && [...s.unchecked].filter((id) => s.labels.has(id)).length,
  );
  const left = open || unchecked || missing;
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<"skip" | "return" | null>(null);
  const review = work?.stage === "review";
  const isGold = useIsGold();
  const can = (p: Permission) => actions.permissions.includes(p);

  const run = async (act: () => Promise<void> | void) => {
    if (busy) return;
    setBusy(true);
    await Promise.resolve(act()).catch(toastError);
    setBusy(false);
  };
  useShortcuts(
    [
      {
        keys: "mod+enter",
        label: first?.label ?? (review ? "Accept" : "Submit"),
        group: "Task",
        inFields: true,
        run: () => void run(first?.run ?? actions.submit),
      },
    ],
    !readOnly,
  );
  useShortcuts(
    [
      {
        keys: INSTEAD,
        label: review ? "Send back" : "Skip",
        group: "Task",
        run: () => setAsking(review ? "return" : "skip"),
      },
    ],
    !readOnly && !busy && (review || !!project.workflow.allow_skip),
  );
  const { before, goOn } = actions;
  const isFinished = readOnly && !!work && work.state in FINISHED;
  const canChange = readOnly && can_change;
  useShortcuts(
    [
      {
        keys: BEFORE,
        label: "Previous task",
        group: "Task",
        inFields: true,
        run: () => before && void run(before.open),
      },
    ],
    !!before?.exists,
  );
  useShortcuts(
    [
      {
        keys: "shift+u",
        label: "Change",
        group: "Task",
        run: () => void run(actions.takeBack),
      },
    ],
    canChange,
  );
  useShortcuts(
    [{ keys: "mod+enter", label: "Continue", group: "Task", run: () => goOn?.() }],
    isFinished && !!goOn,
  );
  const doing = open ? "decide" : unchecked ? "check" : "fill in";
  // The bar leads through what is to decide or to check. At the end of a review it also says to
  // accept, unless this stands right below.
  const isReviewed = !!session.review || (unchecked !== null && !wide);
  const isInBar = hasPlaces || (small ? open + most > 0 : isReviewed);
  const look = { size: wide ? "lg" : "sm", className: wide ? "flex-1" : "" } as const;
  const isSlot = !wide && !!before;
  const last = { ...look, className: wide || isSlot ? "flex-1" : "" };
  // As wide in every view, so that the button before it stays under the pointer of whoever goes
  // back step by step.
  const slot = (buttons: ReactNode) =>
    isSlot ? <div className="flex min-w-48 items-center gap-2">{buttons}</div> : buttons;
  const row = (buttons: ReactNode) => (
    <div className={cn("flex items-center gap-2", wide && "border-t px-3 py-2.5")}>{buttons}</div>
  );

  const back = before && (
    <IconButton
      icon={SkipBack}
      label="Previous task"
      keys={BEFORE}
      size={look.size}
      variant={wide ? "secondary" : "ghost"}
      className={cn(!before.exists && "hidden")}
      disabled={busy || !before.exists}
      onClick={() => run(before.open)}
    />
  );

  const again = canChange && (
    <Tooltip content="Change the labels" keys="shift+u">
      <Button {...look} loading={busy} onClick={() => run(actions.takeBack)}>
        Change
      </Button>
    </Tooltip>
  );

  if (isGone) return null;
  if (readOnly) {
    if (isFinished) {
      return row(
        <>
          {wide && back}
          {again}
          {!wide && back}
          {goOn &&
            slot(
              <Tooltip content="Back to where you were" keys="mod+enter">
                <Button {...last} variant="primary" disabled={busy} onClick={goOn}>
                  Continue
                </Button>
              </Tooltip>,
            )}
        </>,
      );
    }
    if (task.state === "review" && can("task.review")) {
      return row(
        <>
          {again}
          <Button
            {...look}
            variant="primary"
            loading={busy}
            onClick={() => run(() => actions.claim("review"))}
          >
            Review
          </Button>
        </>,
      );
    }
    if (task.state === "todo" && !isGold && !again && can("task.annotate")) {
      return row(
        <Button
          {...look}
          variant="primary"
          loading={busy}
          onClick={() => run(() => actions.claim("annotate"))}
        >
          Label
        </Button>,
      );
    }
    return again && row(again);
  }

  if (small && isByHand) {
    return row(
      <Button {...look} variant="primary" icon={Check} onClick={() => session.review!.done()}>
        Done
      </Button>,
    );
  }

  return row(
    <>
      {back}
      {slot(
        <>
          {review ? (
            <Tooltip content="Send back" keys={INSTEAD}>
              <Button {...look} disabled={busy} onClick={() => setAsking("return")}>
                Send back
              </Button>
            </Tooltip>
          ) : (
            project.workflow.allow_skip && (
              <IconButton
                icon={SkipForward}
                label="Skip"
                keys={INSTEAD}
                size={look.size}
                variant={wide ? "secondary" : "ghost"}
                disabled={busy}
                onClick={() => setAsking("skip")}
              />
            )
          )}
          <Tooltip
            content={
              first
                ? (first.wait ?? first.label)
                : left
                  ? `${left} left to ${doing}`
                  : review
                    ? "Accept"
                    : "Submit"
            }
            keys="mod+enter"
          >
            <Button
              {...look}
              variant={first?.wait || isInBar ? "secondary" : "primary"}
              loading={busy}
              className={cn("min-w-22", last.className)}
              onClick={() => run(first?.run ?? actions.submit)}
            >
              {first?.label ?? (review ? "Accept" : "Submit")}
              {left > 0 && !first && (
                <span
                  className={cn(
                    "num rounded-full px-1.5 text-caption",
                    isInBar ? "bg-canvas" : "bg-canvas/20",
                  )}
                >
                  {left}
                  <span className="sr-only"> left to {doing}</span>
                </span>
              )}
            </Button>
          </Tooltip>
        </>,
      )}
      {asking === "skip" && (
        <ReasonDialog
          onClose={() => setAsking(null)}
          title="Skip"
          label="Reason"
          action="Skip"
          suggestions={["Does not open", "Not clear enough", "Does not belong here"]}
          onSubmit={actions.skip}
        />
      )}
      {asking === "return" && <SendBack onClose={() => setAsking(null)} />}
    </>,
  );
}

export function ReasonDialog({
  onClose,
  title,
  label,
  action,
  suggestions = [],
  ready = true,
  onSubmit,
  children,
}: {
  onClose: () => void;
  title: string;
  label: string;
  action: string;
  /** Reasons that people often have. A click on one is enough. */
  suggestions?: string[];
  /** Whether what stands below the reason is complete. */
  ready?: boolean;
  onSubmit: (reason: string) => Promise<void>;
  children?: ReactNode;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const send = async (why = reason.trim()) => {
    if (!why || !ready || busy) return;
    setBusy(true);
    try {
      await onSubmit(why);
      onClose();
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };
  useShortcuts([
    {
      keys: "mod+enter",
      label: action,
      group: title,
      anywhere: true,
      inFields: true,
      run: () => send(),
    },
  ]);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={title}
      onSubmit={() => send()}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={!reason.trim() || !ready}
          >
            {action}
          </Button>
        </>
      }
    >
      <Field label={label} error={error ? messageOf(error) : null}>
        <Textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {suggestions.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {suggestions.map((s) => (
            <Button key={s} size="xs" disabled={busy} onClick={() => send(s)}>
              {s}
            </Button>
          ))}
        </div>
      )}
      {children}
    </Dialog>
  );
}

/** What the same person did with this task in another tab, while it was open here. */
function doneElsewhere({ save, saveError, workspace }: EditorState): string | null {
  if (save !== "lost" || !saveError?.code.startsWith("already_")) return null;
  if (saveError.code === "already_skipped") return "skipped";
  return workspace.work?.stage === "review" ? "accepted" : "submitted";
}

/** What somebody has to know before they go on. */
function Banner({ aside }: { aside: Aside | null }) {
  const actions = useEditorActions();
  const session = useSession();
  const outdated = useOutdated();
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  // Links that are gone show nowhere else.
  const gone = outdated.map((p) => labels.get(p.annotation_id!)!).filter((l) => !hasClass(l));
  const { returned_because, final_because, item, project, work } = useEditor((s) => s.workspace);
  const elsewhere = useEditor(doneElsewhere);
  const go = useNavigate();
  const save = useEditor((s) => s.save);
  const error = useEditor((s) => s.saveError);
  const [hidden, setHidden] = useState(false);
  const [answer, hideAnswer] = useNewAnswer(aside === "comments");
  const shape = "mx-2.5 mb-2.5 max-md:mx-2 max-md:mb-2";
  if (elsewhere) {
    const next = `/projects/${project.id}/label?stage=${session.stage}`;
    return (
      <Notice
        tone="need"
        className={shape}
        title={`You ${elsewhere} this in another tab`}
        action={<TextButton onClick={() => go(next, { replace: true })}>Next task</TextButton>}
      >
        {session.hasUnsaved && "Your last changes here were not saved."}
      </Notice>
    );
  }
  if (save === "lost") {
    return (
      <Notice
        tone="bad"
        className={shape}
        title={error?.message ?? "This task is no longer yours to change"}
        action={actions.leave && <TextButton onClick={actions.leave}>Leave</TextButton>}
      >
        {error?.status === 404
          ? "The project was deleted, you are no longer in it, or your role was changed."
          : "It was free for a while and somebody else took it, or a manager took it back."}{" "}
        Your last changes were not saved.
      </Notice>
    );
  }
  if (answer) {
    // It comes while somebody works, so nothing may move away from below the pointer.
    return (
      <div className="relative z-20 h-0">
        <Notice
          className="absolute left-1/2 w-max max-w-[min(36rem,calc(100%-1rem))] -translate-x-1/2 bg-raised shadow-pop"
          title={`${answer.author?.name ?? "Somebody"} answered your comment`}
          action={<TextButton onClick={hideAnswer}>Hide</TextButton>}
        >
          {answer.body}
        </Notice>
      </div>
    );
  }
  if (item.state === "failed") {
    return (
      <Notice tone="bad" className={shape} title="This file could not be opened">
        {item.error}
      </Notice>
    );
  }
  if (gone.length && !readOnly) {
    const names = [...new Set(gone.map((l) => `“${session.nameOf(l.class_id)}”`))];
    return (
      <Notice
        tone="warn"
        className={shape}
        title={`${names.join(", ")} ${names.length === 1 ? "is" : "are"} not used any more`}
        action={
          <TextButton onClick={() => session.remove(gone.map((l) => l.id))}>
            Delete {gone.length === 1 ? "it" : "them"}
          </TextButton>
        }
      >
        {plural(gone.length, "link")} from before {gone.length === 1 ? "is" : "are"} still here.
      </Notice>
    );
  }
  if (final_because) {
    return (
      <Notice className={shape} title="Read only">
        {final_because}.
      </Notice>
    );
  }
  if (returned_because && work && !hidden) {
    return (
      <Notice
        tone="need"
        className={shape}
        title={
          work.stage === "review" ? "Sent back earlier, and submitted again" : "This was sent back"
        }
        action={<TextButton onClick={() => setHidden(true)}>Hide</TextButton>}
      >
        {returned_because}
      </Notice>
    );
  }
  return null;
}

/** A tool in the left column. */
export function ToolButton({
  icon,
  label,
  keys,
  active,
  onClick,
  disabled,
}: {
  icon: LucideIcon;
  label: string;
  keys?: string;
  active?: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <IconButton
      icon={icon}
      label={label}
      keys={keys}
      side="right"
      size="md"
      pressed={active}
      onClick={onClick}
      disabled={disabled}
    />
  );
}

/** A thin line between groups of tools or controls. On a phone the tools are in a row, too. */
export const Divider = ({ vertical }: { vertical?: boolean }) => (
  <span
    aria-hidden
    className={cn(
      "shrink-0 bg-line-2 last:hidden",
      vertical ? "mx-1 h-5 w-px" : "my-1 h-px w-6 max-md:mx-1 max-md:my-0 max-md:h-5 max-md:w-px",
    )}
  />
);
