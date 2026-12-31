/** Two or more responses next to each other, each with its own questions below it. */
import { ChevronRight } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { StateGlyph, TextButton } from "@/ui";
import { Asks } from "./Asks";
import { Content, Different } from "./Body";
import { StepRow, Steps } from "./Conversation";
import { letter, type Part, plainText, type Response, stepsOf } from "./content";
import { useAnswers, useChat, useFocus, useReveal } from "./context";
import { difference, share } from "./diff";
import { isOpen } from "./flow";
import { ShortReference } from "./Sources";
import { scoreOf, scoreText } from "./score";

/** Narrower than this, nobody reads two texts next to each other with pleasure. */
const COLUMN = 340;
/** The least height of a long text above its questions. With less room, the page scrolls as well. */
const TEXT = 150;
/** Whether there is room for only one response at a time. */
export const isNarrow = (width: number): boolean => width < COLUMN * 2;

const textOf = (response: Response | undefined): string => plainText(response?.content) ?? "";

export function Responses({
  width,
  comparing,
  together,
}: {
  /** The room there is, in pixels. */
  width: number;
  /** Mark the words that differ. */
  comparing: boolean;
  /** Scroll all columns at once. */
  together: boolean;
}) {
  const { flow, order } = useChat();
  const narrow = isNarrow(width);
  const room = order.length <= 3 && width >= order.length * COLUMN ? order.length : 2;
  const [pair, setPair] = useState([0, 1]);
  const focused = useFocus((f) => order.findIndex((r) => `responses/${r.id}` === f.response));
  const last = useRef(0);

  // A response that is not in view takes the place of the one that was not looked at last.
  useEffect(() => {
    if (focused < 0) return;
    const kept = last.current;
    last.current = focused;
    setPair((pair) => {
      if (pair.includes(focused)) return pair;
      return [pair[0] === kept ? kept : pair[1]!, focused].sort((a, b) => a - b);
    });
  }, [focused]);

  const shown = !narrow && room === order.length ? order.map((_, i) => i) : pair;
  const [first, second] = [order[shown[0]!], order[shown[1]!]];
  const ranges = useMemo(
    () => (comparing && shown.length === 2 ? difference(textOf(first), textOf(second)) : null),
    [comparing, shown.length, first, second],
  );
  const alike = ranges && share(textOf(first), ranges[0]) < 0.8;
  const panes = useRef<HTMLDivElement>(null);
  useTogether(panes, together && !narrow, shown.join());
  useRoomToRead(panes, shown.join());
  const visible = narrow ? [Math.max(focused, 0)] : shown;
  const column = (at: number) => {
    const place = shown.indexOf(at);
    return (
      <Column
        key={at}
        response={order[at]!}
        name={letter(at)}
        narrow={narrow}
        different={
          alike && place >= 0 && <Different text={textOf(order[at])} ranges={ranges![place]!} />
        }
      />
    );
  };
  const nothingShared = ranges && !alike && (
    <p className="shrink-0 px-5 pb-2 text-caption text-ink-2">
      {letter(shown[0]!)} and {letter(shown[1]!)} share almost no wording, so there are no
      differences to mark.
    </p>
  );
  if (narrow) {
    return (
      <>
        {nothingShared}
        {visible.map(column)}
      </>
    );
  }
  return (
    <>
      {room < order.length && (
        <div className="flex shrink-0 items-center gap-1 px-4 pb-1.5">
          {order.map((r, i) => (
            <button
              key={r.id}
              type="button"
              aria-pressed={pair.includes(i)}
              onClick={() => flow.goTo(`responses/${r.id}`)}
              className="flex h-8 min-w-11 items-center justify-center gap-1.5 rounded-sm px-2 font-[600] text-ink-2 hover:bg-hover aria-pressed:bg-pressed aria-pressed:text-ink"
            >
              {letter(i)}
              <Answered part={`responses/${r.id}`} />
            </button>
          ))}
          <span className="ml-2 text-caption text-ink-3">
            {plural(order.length, "response")}, two in view
          </span>
        </div>
      )}
      {nothingShared}
      {/* The questions stand right below the longer text, on one line in all columns. */}
      <div
        ref={panes}
        data-panes
        style={{
          ["--asks" as string]: keptShare(),
          gridTemplateColumns: `repeat(${visible.length}, minmax(0, 1fr))`,
        }}
        // In a low window there is no room for both, and everything scrolls together.
        className="grid divide-x border-t [grid-template-rows:auto_minmax(0,1fr)_auto] [@media(max-height:40rem)]:shrink-0"
      >
        {visible.map(column)}
      </div>
    </>
  );
}

function Column({
  response,
  name,
  narrow,
  different,
}: {
  response: Response;
  name: string;
  /** Alone on a small screen, in a page that scrolls as a whole. */
  narrow: boolean;
  different: ReactNode;
}) {
  const { flow } = useChat();
  const id = `responses/${response.id}`;
  const part = flow.parts.find((p) => p.id === id)!;
  const active = useFocus((f) => f.part === id);
  const ref = useReveal<HTMLElement>(active && narrow, "start");
  const asks = part.questions.length > 0;
  return (
    <section
      ref={ref}
      aria-label={`Response ${name}`}
      data-part={id}
      onClickCapture={() => flow.read(id)}
      className={cn("min-w-0", narrow ? "px-5 pb-8" : "row-span-3 grid grid-rows-subgrid")}
    >
      <header data-fixed className={cn("flex items-center gap-2.5 pb-2", !narrow && "px-5 pt-2.5")}>
        <span
          className={cn(
            "grid size-7 place-items-center rounded-sm font-[640] text-body transition-colors",
            active && !narrow ? "bg-ink text-canvas" : "bg-pressed text-ink",
          )}
        >
          {name}
        </span>
        <ScoreSoFar part={part} />
      </header>
      <div
        data-scroll={!narrow || undefined}
        className={cn(!narrow && "min-h-0 overflow-y-auto px-5 pb-5")}
      >
        <div className="max-w-[72ch]">{different || <ResponseBody response={response} />}</div>
      </div>
      <div
        data-fixed
        className={cn(
          "relative min-w-0",
          !narrow && "max-h-(--asks) [@media(max-height:40rem)]:max-h-none",
        )}
      >
        {asks && !narrow && (
          <>
            <span
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-full h-6 bg-linear-to-t from-canvas"
            />
            <Divide />
          </>
        )}
        {asks && (
          <Asks
            part={part}
            folds={!narrow}
            className={cn(narrow ? "-mx-2.5 mt-5" : "h-full overflow-y-auto px-2.5 pb-1.5")}
          />
        )}
      </div>
    </section>
  );
}

const SHARE = "oa-chat-asks-height";
const keptShare = (): string => localStorage.getItem(SHARE) ?? "25vh";

/** The edge above the questions. Dragging it gives them more or less room, in all columns. */
function Divide() {
  return (
    <div
      aria-hidden
      className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize transition-colors hover:bg-accent/30"
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const panes = e.currentTarget.closest<HTMLElement>("[data-panes]")!;
        const { bottom } = panes.getBoundingClientRect();
        const share = Math.max(0.12, Math.min(0.7, (bottom - e.clientY) / window.innerHeight));
        panes.style.setProperty("--asks", `${Math.round(share * 100)}vh`);
      }}
      onPointerUp={(e) => {
        const panes = e.currentTarget.closest<HTMLElement>("[data-panes]")!;
        localStorage.setItem(SHARE, panes.style.getPropertyValue("--asks"));
      }}
    />
  );
}

export function ResponseBody({ response }: { response: Response }) {
  if (!response.messages?.length)
    return <Content content={response.content} target={`responses/${response.id}`} />;
  return (
    <div className="space-y-6">
      {stepsOf(response.messages).map((step) => (
        <StepRow key={step.index} step={step} />
      ))}
    </div>
  );
}

/** Points reached so far, and how many criteria wait for an answer. */
export function ScoreSoFar({ part }: { part: Part }) {
  const { flow } = useChat();
  const text = useAnswers((answers) => {
    const asks = flow.asks(part);
    const score = scoreOf(
      part.questions.map((a) => a.question),
      answers,
      part.id === "item" ? undefined : part.id,
    );
    const done = asks.filter((a) => !isOpen(a, answers)).length;
    return [
      score && `${scoreText(score)} points${done < asks.length ? " so far" : ""}`,
      asks.length > 1 && `${done} of ${asks.length} answered`,
    ]
      .filter(Boolean)
      .join("\n");
  });
  const [first, second] = text.split("\n");
  return (
    <>
      <span className={cn("num", second ? "font-[580]" : "text-caption text-ink-3")}>{first}</span>
      {second && <span className="num text-caption text-ink-3">{second}</span>}
    </>
  );
}

/** Whether everything about a part has an answer. */
export function Answered({ part }: { part: string }) {
  const { flow } = useChat();
  const found = flow.parts.find((p) => p.id === part);
  const open = useAnswers((a) => !!found && flow.asks(found).some((x) => isOpen(x, a)));
  return found?.questions.length ? <StateGlyph state={open ? "todo" : "done"} /> : null;
}

/** Keeps the columns at the same height while one of them scrolls. */
function useTogether(ref: RefObject<HTMLElement | null>, enabled: boolean, shown: string) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: other columns are other elements
  useEffect(() => {
    const columns = [...(ref.current?.querySelectorAll<HTMLElement>("[data-scroll]") ?? [])];
    if (!enabled) return;
    let leader: HTMLElement | null = null;
    let timer = 0;
    const follow = (event: Event) => {
      const from = event.currentTarget as HTMLElement;
      if (leader && leader !== from) return;
      leader = from;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        leader = null;
      }, 120);
      for (const column of columns) if (column !== from) column.scrollTop = from.scrollTop;
    };
    for (const column of columns) column.addEventListener("scroll", follow, { passive: true });
    return () => {
      for (const column of columns) column.removeEventListener("scroll", follow);
    };
  }, [ref, enabled, shown]);
}

/** Keeps the columns high enough for what stands around the texts, and TEXT of the longest one. */
function useRoomToRead(ref: RefObject<HTMLElement | null>, shown: string) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: other columns are other elements
  useEffect(() => {
    const panes = ref.current;
    if (!panes) return;
    const texts = [...panes.querySelectorAll<HTMLElement>("[data-scroll] > *")];
    const watch = new ResizeObserver(() => {
      const [name, , asks] = getComputedStyle(panes).gridTemplateRows.split(" ").map(parseFloat);
      const longest = Math.max(...texts.map((text) => text.offsetHeight));
      panes.style.minHeight = `${name! + Math.min(TEXT, longest) + asks!}px`;
    });
    for (const part of [...panes.querySelectorAll("[data-fixed]"), ...texts]) watch.observe(part);
    return () => watch.disconnect();
  }, [ref, shown]);
}

const ABOVE = 38; // pixels of the line above what was said

/** How high an element is, as a ref to put on it. */
function useHeight(): [(element: HTMLElement | null) => void, number] {
  const [height, setHeight] = useState(0);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return setHeight(0);
    const observer = new ResizeObserver(() => setHeight(element.offsetHeight));
    observer.observe(element);
    return () => {
      observer.disconnect();
      setHeight(0);
    };
  }, []);
  return [ref, height];
}

/**
 * What was said before the responses. Older messages are folded away. It has the room that the
 * responses leave free, and gives the most of it to them when both are long, unless its own
 * messages are judged now, or somebody opened the older ones to read them.
 */
export function Prompt({
  width,
  narrow,
  reference,
}: {
  width: number;
  narrow: boolean;
  reference: boolean;
}) {
  const { content, flow, lead } = useChat();
  const steps = useMemo(() => stepsOf(content.messages), [content]);
  const judging = useFocus((f) => f.part.startsWith("messages/"));
  const [said, height] = useHeight();
  const asking = flow.parts.some((p) => p.id.startsWith("messages/") && p.questions.length);
  const from = asking
    ? 0
    : Math.max(
        0,
        steps.findLastIndex((s) => s.message.role === "user"),
      );
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(true);
  const shown = all ? steps : steps.slice(from);
  return (
    <section
      className={cn(
        "flex flex-col px-5 pt-1.5",
        narrow ? "shrink-0" : "shrink-[1000] [@media(max-height:40rem)]:shrink-0",
      )}
      style={
        narrow ? undefined : { minHeight: `min(${judging || all ? 60 : 17}%, ${height + ABOVE}px)` }
      }
    >
      <header className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-3 text-caption text-ink-3">
        {steps.length > 0 && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="-ml-1 flex items-center gap-1 rounded-xs py-1 pr-1 font-[560] text-ink-2 hover:text-ink pointer-coarse:min-h-11"
          >
            <ChevronRight
              aria-hidden
              className={cn("size-3.5 text-ink-3 transition-transform", open && "rotate-90")}
            />
            {steps.length > 1 ? "Conversation" : "Prompt"}
          </button>
        )}
        {open && from > 0 && (
          <TextButton className="text-caption pointer-coarse:py-3" onClick={() => setAll(!all)}>
            {all ? "Show only the last question" : `Show ${plural(from, "earlier message")}`}
          </TextButton>
        )}
        <span className="ml-auto" title="Responses are in random order, the same for everybody">
          Random order
        </span>
      </header>
      {open && steps.length > 0 && (
        <div className="min-h-0 overflow-y-auto" data-scroll={asking || undefined}>
          <div ref={said} className={cn("pt-1 pb-3", !asking && "max-w-[90ch] space-y-5")}>
            {asking ? (
              <div className={cn(lead && "md:pl-9")}>
                <Steps beside={width >= 820} reference={reference} />
              </div>
            ) : (
              <>
                {shown.map((step) =>
                  shown.length === 1 ? (
                    <div key={step.index} className="w-fit rounded-md bg-ground px-4 py-2.5">
                      <StepRow step={step} plain />
                    </div>
                  ) : (
                    <StepRow key={step.index} step={step} />
                  ),
                )}
                <ShortReference inline={reference} />
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
