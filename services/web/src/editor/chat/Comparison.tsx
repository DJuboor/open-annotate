/** Responses next to each other below what was asked, on one page that scrolls as a whole. */
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { TextButton, Tooltip } from "@/ui";
import { Different } from "./Body";
import { ResponseBody, StepRow, Steps } from "./Conversation";
import { letter, plainText, type Response, stepsOf } from "./content";
import { useChat, useFocus } from "./context";
import { difference, share } from "./diff";
import { useLook, useOpensAt, useStaysInView } from "./page";
import { ShortReference } from "./Sources";

/** Narrower than this, nobody reads two texts next to each other with pleasure. */
const COLUMN = 340;
/** With more responses than fit, the next one looks in from the side. */
const ONE_OF_MANY = 400;
/** Whether there is room for only one response at a time. */
export const isNarrow = (width: number): boolean => width < COLUMN * 2;

const HEAD = 48; // pixels of the line with the letters, which stays in view
const textOf = (response: Response | undefined): string => plainText(response?.content) ?? "";

export function Comparison({
  width,
  comparing,
  reference,
}: {
  /** The room there is, in pixels. */
  width: number;
  /** Mark the words that differ. */
  comparing: boolean;
  reference: boolean;
}) {
  const { order, flow } = useChat();
  const page = useRef<HTMLDivElement>(null);
  const narrow = isNarrow(width);
  const at = useFocus((f) => order.findIndex((r) => `responses/${r.id}` === f.response));
  const asksSteps = flow.parts.some((p) => p.id.startsWith("messages/") && p.questions.length);
  useOpensAt(page, asksSteps ? null : "[data-opens]");
  useLook(page, "message");
  usePlaces(page, narrow);

  const [first, second] = usePair(Math.max(at, 0));
  const [a, b] = [textOf(order[first]), textOf(order[second])];
  const ranges = useMemo(() => (comparing ? difference(a, b) : null), [comparing, a, b]);
  const isAlike = ranges && share(a, ranges[0]) < 0.8;
  const shown = narrow ? order.slice(Math.max(at, 0), Math.max(at, 0) + 1) : order;
  const fits = width >= order.length * COLUMN;
  return (
    <div
      ref={page}
      data-scroll
      // Both ways in one box, so that the letters stay in view while either is scrolled.
      className="@container relative min-h-0 flex-1 overflow-auto overscroll-x-contain"
    >
      <div className="sticky left-0 w-[100cqw]">
        {asksSteps ? (
          <div className="mx-auto max-w-[50rem] px-3 pt-4 pb-4 md:px-6">
            <Steps reference={reference} />
          </div>
        ) : (
          <Before page={page} reference={reference} />
        )}
        {ranges && !isAlike && (
          <p className="px-5 pb-3 text-caption text-ink-2">
            {letter(first)} and {letter(second)} share almost no wording, so there are no
            differences to mark.
          </p>
        )}
      </div>
      <div
        data-columns
        className={cn(!narrow && "grid grid-flow-col divide-x border-t")}
        style={
          narrow
            ? undefined
            : {
                width: fits ? "100%" : order.length * ONE_OF_MANY,
                gridTemplateColumns: `repeat(${order.length}, minmax(0, 1fr))`,
              }
        }
      >
        {shown.map((response) => {
          const i = order.indexOf(response);
          const range = i === first ? ranges?.[0] : i === second ? ranges?.[1] : undefined;
          return (
            <Column key={response.id} id={`responses/${response.id}`} name={letter(i)} page={page}>
              {isAlike && range ? (
                <Different text={textOf(response)} ranges={range} />
              ) : (
                <ResponseBody response={response} />
              )}
            </Column>
          );
        })}
      </div>
    </div>
  );
}

/** What was said before the responses. It opens at the last question, with the rest above it. */
function Before({
  page,
  reference,
}: {
  page: React.RefObject<HTMLElement | null>;
  reference: boolean;
}) {
  const { content } = useChat();
  const steps = useMemo(() => stepsOf(content.messages), [content]);
  const from = Math.max(
    0,
    steps.findLastIndex((s) => s.message.role === "user"),
  );
  const row = (step: (typeof steps)[number]) => (
    <StepRow key={step.index} step={step} target={`messages/${step.index}`} />
  );
  return (
    <div className="mx-auto max-w-[50rem] px-5 pt-4 pb-5">
      {from > 0 && <div className="space-y-6 pb-6">{steps.slice(0, from).map(row)}</div>}
      <div data-opens={from > 0 || undefined} className="space-y-6">
        {from > 0 && (
          <p className="text-center">
            <TextButton
              className="text-caption text-ink-3"
              onClick={() => page.current?.scrollTo({ top: 0, behavior: "smooth" })}
            >
              {plural(from, "earlier message")} above
            </TextButton>
          </p>
        )}
        {steps.slice(from).map(row)}
        <ShortReference inline={reference} />
      </div>
    </div>
  );
}

function Column({
  id,
  name,
  page,
  children,
}: {
  id: string;
  name: string;
  page: React.RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const { flow } = useChat();
  const isAt = useFocus((f) => f.part === id);
  const ref = useRef<HTMLElement>(null);
  const body = useStaysInView({ above: HEAD });
  const move = useFocus((f) => (f.part === id ? f.move : 0));
  // biome-ignore lint/correctness/useExhaustiveDependencies: every move counts, also to the same place
  useEffect(() => {
    if (move) bringColumn(page.current!, ref.current!, flow.store.getState().isToRead);
  }, [move]);
  return (
    <section
      ref={ref}
      aria-label={`Response ${name}`}
      data-part={id}
      onClickCapture={() => flow.read(id)}
      className="min-w-0"
    >
      <header
        className="sticky top-0 z-10 flex items-center bg-canvas px-5"
        style={{ height: HEAD }}
      >
        <Tooltip content="In random order, the same for everybody">
          <button
            type="button"
            onClick={() => flow.goTo(id)}
            className={cn(
              "grid size-7 place-items-center rounded-[8px] font-[640] text-body transition-colors",
              isAt ? "bg-ink text-canvas" : "bg-pressed text-ink",
            )}
          >
            {name}
          </button>
        </Tooltip>
      </header>
      <div ref={body} className="sticky px-5 pb-10">
        <div className="max-w-[72ch]">{children}</div>
      </div>
    </section>
  );
}

/** Brings a response into view from the side, and its beginning when somebody wants to read it. */
function bringColumn(pane: HTMLElement, column: HTMLElement, isToRead: boolean): void {
  const [view, box] = [pane.getBoundingClientRect(), column.getBoundingClientRect()];
  const across = Math.max(0, box.right - view.right) || Math.min(0, box.left - view.left);
  const isAway = box.top > view.bottom - 2 * HEAD || box.bottom < view.top + 2 * HEAD;
  const isBegun = box.top >= view.top && !isAway;
  const down = isAway || (isToRead && !isBegun) ? box.top - view.top : 0;
  if (across || down) pane.scrollBy({ left: across, top: down, behavior: "smooth" });
}

/** The two responses whose words are compared: the one that is read, and the one before it. */
function usePair(at: number): [number, number] {
  const [pair, setPair] = useState<[now: number, before: number]>([0, 1]);
  if (pair[0] !== at) setPair([at, pair[0]]);
  return pair[0] < pair[1] ? pair : [pair[1], pair[0]];
}

/** Where only one fits, each response keeps the place at which somebody stopped to read another. */
function usePlaces(page: React.RefObject<HTMLElement | null>, narrow: boolean): void {
  const response = useFocus((f) => f.response);
  const places = useRef(new Map<string, number>());
  const shown = useRef(response);
  useLayoutEffect(() => {
    const pane = page.current;
    if (!pane || !narrow) return;
    if (shown.current !== response) {
      const start = pane.querySelector<HTMLElement>("[data-columns]")!.offsetTop;
      const top = places.current.get(response) ?? Math.min(pane.scrollTop, start);
      shown.current = response;
      pane.scrollTop = top;
    }
    const keep = () => places.current.set(response, pane.scrollTop);
    pane.addEventListener("scroll", keep, { passive: true });
    return () => pane.removeEventListener("scroll", keep);
  }, [page, response, narrow]);
}
