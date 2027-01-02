/**
 * Holding a conversation with one or more models. People write, the models answer next to each
 * other, people judge the answers on the card beside them, and the conversation goes on with the
 * better one.
 */
import { Undo2 } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton, loadMarkdown, toast, toastError } from "@/ui";
import { AnswerSheet, headOf, Sheet, WIDTHS } from "../chat/AnswerSheet";
import { AROUND, useKept, useWidth, WRAPPED } from "../chat/ChatEditor";
import { StepRow } from "../chat/Conversation";
import { type Criterion, readContent, stepsOf } from "../chat/content";
import { type Chat, ChatProvider, useChat } from "../chat/context";
import { answersOf, Flow, isOpen } from "../chat/flow";
import { Keys } from "../chat/keys";
import { Opening } from "../chat/Opening";
import { disputed, useOthers } from "../chat/others";
import { useLook, usePlaces } from "../chat/page";
import { Step, TextMenu, TextSwitch } from "../chat/ReadingBar";
import { useEditor, useProblems, useSession } from "../context";
import { EditorFrame, type First, useSmall } from "../Frame";
import { Compare } from "../panels";
import { useInstructions } from "../panels/Instructions";
import { goesOnWith, isWriting } from "../turns";
import type { Turn } from "../types";
import { BetterButtons } from "./BetterAnswer";
import { Composer, LastMessage } from "./Composer";
import { asChat, asksEach, newTurn, partsOfTurns } from "./parts";
import { TurnQuestions } from "./TurnQuestions";
import { COLUMN, isNarrow, TurnView } from "./TurnView";
import { Talk } from "./talk";

loadMarkdown();

/** Pixels of a phone's sheet while somebody writes: only its grip, and the button below it. */
const CLOSED = 24;

export function TalkEditor() {
  const session = useSession();
  const { item, label_schema: schema, project, work } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const rules = project.workflow.talk!;
  const answering = rules.answers ?? 2;
  const [least, most] = [rules.min_turns ?? 1, rules.max_turns ?? 10];
  const talking = !readOnly && work?.stage === "annotate";
  const small = useSmall();
  const isTouch = useMedia("(pointer: coarse)");

  const [talk] = useState(() => new Talk(session, answering));
  useEffect(() => {
    talk.start();
    return () => talk.close();
  }, [talk]);
  const turns = useStore(talk.store, (s) => s.turns);
  const rewriting = useStore(talk.store, (s) => s.rewriting);
  const labels = useEditor((s) => s.labels);

  const content = useMemo(() => readContent(item.content), [item]);
  const questions = useMemo(() => schema.questions ?? [], [schema]);
  const last = turns.length - 1;
  const canGoOn = talking && turns.length < most;
  const flow = useFlow(turns, questions, content.rubric, talking, canGoOn);
  flow.ticks = !small && answering > 1;

  const [formatted, setFormatted] = useKept("formatted", true);
  const chat = useMemo(
    (): Chat => ({ flow, content, order: [], questions, names: [], formatted, marking: false }),
    [flow, content, questions, formatted],
  );

  const newest = turns[last];
  const writing = !!newest && isWriting(newest);
  const answers = answersOf(labels);
  const left = flow.parts
    .filter((p) => p.id.startsWith("turns/"))
    .filter((p) => `${p.id}/`.startsWith(`turns/${last}/`))
    .flatMap((p) => flow.asks(p))
    .filter((a) => isOpen(a, answers));
  const due = left.find((a) => a.question.required);
  const on = newest && goesOnWith(schema, newest, last, labels);
  // The next message can be sent: the last turn is judged, and it is known how it goes on.
  const settled = !newest || (!writing && !!on && !due);
  const canWrite = canGoOn && settled && rewriting === null;
  // The caret goes there by itself when nothing else may be wanted before: whoever talks decides
  // whether to ask a model again that failed, and nobody knows whether more choices follow the
  // first one.
  const failed = newest?.responses.filter((r) => r.state === "failed") ?? [];
  const several =
    !!newest &&
    !newest.rewritten &&
    flow.part?.id !== "item" &&
    flow.asked?.question.type === "multiselect";
  const hasAnswered = !!flow.asked?.question.required; // what nobody has to answer can wait
  const isJudged =
    canWrite && !several && (hasAnswered || left.every((a) => a.question.type === "text"));
  const ready = isJudged && !failed.length;

  const composer = useRef<HTMLDivElement>(null);
  const write = () => composer.current?.querySelector("textarea")?.focus({ preventScroll: true });
  const isReading = useInstructions().isOpen;
  const done = useStore(flow.store, (f) => f.done);
  // biome-ignore lint/correctness/useExhaustiveDependencies: when it becomes ready, and after every last answer
  useEffect(() => {
    if (!ready || isTouch) return;
    const at = document.activeElement;
    // Escape closes the instructions, and not in a field.
    if (isReading) composer.current?.querySelector("textarea")?.blur();
    else if (!at?.matches("textarea, input")) write();
  }, [ready, done, isReading]);

  /** To what is missing before the next message, or before the end. */
  const goToMissing = () => {
    if (rewriting !== null) toast("Save your better answer first");
    else if (due) flow.goToQuestion(due.key);
    else if (writing || settled) write();
    else toast(on ? "Judge the answers first" : "Choose the answer to go on with, or ask again");
  };
  // Submitting goes to what its message names.
  const reminded = useEditor((s) => s.reminded);
  const [missing] = useProblems();
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody submits, not when problems change
  useEffect(() => {
    if (reminded && missing && !flow.goToQuestion(missing.field)) write();
  }, [reminded]);

  const more = least - turns.length;
  const first: First | undefined =
    talking && more > 0
      ? {
          label: plural(more, "more message"),
          wait: `Write ${plural(more, "more message")} before you submit`,
          run: goToMissing,
        }
      : undefined;

  const [ref, width] = useWidth();
  const narrow = small || (width > 0 && isNarrow(width, answering));
  const [tall, setTall] = useState(100); // pixels of the question that is asked, on a phone
  const others = useOthers();
  const differing = useMemo(
    () =>
      disputed(
        others,
        flow.parts.flatMap((p) => p.questions),
      ),
    [others, flow],
  );

  const takeBack = () => void talk.takeBack().catch(toastError);
  const canTakeBack = talking && newest?.message != null && !writing && rewriting === null;
  const better =
    talking && !writing && newest && on && rewriting === null
      ? () => {
          const chosen = newest.responses.find((r) => r.id === on)!;
          talk.rewrite(newest.rewritten ?? chosen.content);
        }
      : null;
  const canRewrite = rules.rewrite ?? true;
  useShortcuts(
    [
      {
        keys: "e",
        label: "Write a better answer",
        group: "Conversation",
        run: () => better?.(),
      },
    ],
    canRewrite && !!better,
  );
  useShortcuts(
    [
      {
        keys: "shift+backspace",
        label: "Take the last message back",
        group: "Conversation",
        run: takeBack,
      },
    ],
    canTakeBack,
  );
  useShortcuts(
    [
      {
        keys: "r",
        label: "Ask again",
        group: "Conversation",
        run: () => void talk.again(failed[0]!.id),
      },
    ],
    talking && failed.length > 0 && !writing,
  );

  const hasPanel = questions.length > 0;
  const whole = flow.parts.find((p) => p.id === "item");
  const asksTurns = questions.length > (whole?.questions.length ?? 0);
  // Nobody can say how all of it went before there is enough of it.
  const asksWhole = !asksTurns || !talking || turns.length >= least;
  const columns = asksEach(questions) ? answering : 1;
  const looks = { onFormatted: () => setFormatted(!formatted) };
  // On a phone there is room for the questions about the last answers, or for what comes after them.
  const hasField = talking && (!small || settled || rewriting !== null);
  const isSwitched = small && talking && !hasField && answering > 1;
  return (
    <ChatProvider value={chat}>
      <EditorFrame
        first={first}
        panelWidth={WIDTHS[columns]}
        finishesInPanel
        peek={
          isJudged || rewriting !== null
            ? CLOSED
            : Math.min(tall + AROUND, window.innerHeight * 0.42)
        }
        thumb={() =>
          hasField ? null : (
            <div className="flex h-13 shrink-0 items-center gap-0.5 px-2 text-ink-2">
              {isSwitched && newest ? (
                <ChatProvider value={{ ...chat, ...asChat(newest) }}>
                  <TextSwitch
                    place={`turns/${last}/responses`}
                    className="mr-1 min-w-0 flex-1 [&>button]:pointer-coarse:h-10"
                  />
                </ChatProvider>
              ) : talking ? (
                <span className="flex-1" />
              ) : (
                <Step />
              )}
              {talking && (
                <IconButton
                  icon={Undo2}
                  label="Take your last message back"
                  size="md"
                  disabled={!canTakeBack}
                  onClick={takeBack}
                />
              )}
              <TextMenu {...looks} side="top" />
            </div>
          )
        }
        bar={!small && <TextMenu {...looks} />}
        panel={
          hasPanel && (
            <>
              {!small && <Compare />}
              <Sheet first={first}>
                <AnswerSheet
                  blocks={
                    whole && asksWhole
                      ? [
                          {
                            id: "item",
                            name: asksTurns ? whole.name : undefined,
                            ...headOf(whole, questions),
                            parts: [whole],
                          },
                        ]
                      : []
                  }
                  onTall={small ? setTall : undefined}
                >
                  {asksTurns && <TurnQuestions turns={turns} />}
                </AnswerSheet>
              </Sheet>
              {small && <Compare />}
            </>
          )
        }
      >
        <Keys differing={differing} />
        <div
          ref={ref}
          data-chat
          data-layout="talk"
          className={cn(
            "flex h-full flex-col bg-canvas [font-feature-settings:'calt'_0] [font-variant-ligatures:none]",
            WRAPPED,
          )}
        >
          <Conversation
            {...{ talk, turns, talking, settled, narrow, isSwitched, answering, least, most }}
            judged={!due}
          />
          {hasField && (
            <div
              data-composer // messages keep clear of it
              className={cn(COLUMN, "shrink-0 max-md:px-3")}
            >
              {rewriting !== null && on ? (
                <BetterButtons talk={talk} text={rewriting} response={on} />
              ) : canGoOn ? (
                <Composer
                  talk={talk}
                  field={composer}
                  isFirst={!turns.length && !content.messages.length}
                  isReady={canWrite}
                  isAsked={!writing && !settled}
                  onEarly={goToMissing}
                  onFocus={() => flow.write(true)}
                  onBlur={() => flow.write(false)}
                >
                  {newest && (
                    <LastMessage
                      hasBetter={!!newest.rewritten}
                      onBetter={canRewrite ? better : undefined}
                      onTakeBack={canTakeBack ? takeBack : null}
                    />
                  )}
                </Composer>
              ) : (
                <div className="flex flex-wrap items-center gap-1 border-t py-3 text-ink-2">
                  <p className="mr-auto">
                    This conversation has {plural(most, "message")}, the most it can have.
                  </p>
                  <LastMessage
                    hasBetter={!!newest?.rewritten}
                    onBetter={canRewrite ? better : undefined}
                    onTakeBack={canTakeBack ? takeBack : null}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </EditorFrame>
    </ChatProvider>
  );
}

/**
 * Where somebody is in the questions. They are others when a turn comes or goes, and not with every
 * word of an answer. Whoever talks is at the last turn then, and whoever reads begins at the first.
 */
function useFlow(
  turns: Turn[],
  questions: Chat["questions"],
  rubric: Criterion[],
  talking: boolean,
  talks: boolean,
) {
  const session = useSession();
  const before = useRef<Flow>(undefined);
  const shape = turns.map((t) => t.responses.map((r) => r.state).join()).join(";");
  // biome-ignore lint/correctness/useExhaustiveDependencies: shape stands for the turns
  return useMemo(() => {
    // Before the first message its questions are on the sheet already, and the keys wait for them.
    const all = turns.length ? turns : [newTurn(null, 1)];
    const parts = partsOfTurns(all, questions, rubric);
    const stops = parts.filter((p) => /^turns\/\d+$/.test(p.id));
    const flow = new Flow(session, parts, stops, ["A", "B"]);
    flow.talks = talks;
    const last = stops.at(-1)?.id;
    if (talking && last) {
      flow.touch(last);
      // Where only one answer fits, the one stays that was read while others were being written.
      const read = before.current?.store.getState().response ?? "";
      const begins = `${last}/responses/`;
      flow.read(read.startsWith(begins) ? read : `${begins}${all.at(-1)!.responses[0]!.id}`);
      if (before.current?.store.getState().isWriting) flow.write(true);
    }
    before.current = flow;
    return flow;
  }, [shape, questions, rubric, talking, talks, session]);
}

/** Everything that was said, below what it is about. */
function Conversation({
  talk,
  turns,
  talking,
  judged,
  settled,
  narrow,
  isSwitched,
  answering,
  least,
  most,
}: {
  talk: Talk;
  turns: Turn[];
  talking: boolean;
  /** Everything about the last turn that has to be answered is. */
  judged: boolean;
  settled: boolean;
  narrow: boolean;
  isSwitched: boolean;
  answering: number;
  least: number;
  most: number;
}) {
  const { content } = useChat();
  const topic = content.topic?.trim();
  const isEmpty = !turns.length && !content.messages.length;
  const last = turns.length - 1;
  const pane = useRef<HTMLDivElement>(null);
  const isWritingBetter = useStore(talk.store, (s) => s.rewriting !== null);
  // Where the answers stand next to each other, nothing moves once they are judged.
  const reading = !narrow || !settled;
  const bottom = useBottom(
    pane,
    `${turns.length} ${reading}`,
    talking && !isWritingBetter,
    reading,
  );
  useLook(pane, "message", `turns/${last}`);
  usePlaces(pane, narrow && !settled);
  return (
    <>
      {!isEmpty && <Topic topic={topic} count={turns.length} {...{ least, most, talking }} />}
      <div
        ref={pane}
        data-scroll
        onScroll={bottom.onScroll}
        className={cn(
          "relative min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]",
          isEmpty && "grid",
        )}
      >
        <div ref={bottom.content} className={cn(isEmpty && "my-auto py-6")}>
          {isEmpty && (
            <Opening title={topic || "Talk about whatever you like"}>
              {talking ? howItGoes(answering, least, most) : "Nothing was said yet."}
            </Opening>
          )}
          {content.messages.length > 0 && (
            <div className={cn(COLUMN, "space-y-7 pt-6")}>
              {stepsOf(content.messages).map((step) => (
                <StepRow key={step.index} step={step} />
              ))}
            </div>
          )}
          {turns.map((turn, i) => (
            <TurnView
              key={i}
              {...{ talk, turn, talking, narrow }}
              number={i}
              isLast={i === last}
              isNumbered={last > 0}
              judged={judged}
              isSwitched={isSwitched && i === last}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function howItGoes(answers: number, least: number, most: number): string {
  const who =
    answers > 1
      ? `Write a message. ${["", "", "Two", "Three", "Four"][answers]} answers come back, and the conversation goes on with the better one.`
      : "Write a message, and a model answers.";
  if (least === most) return `${who} It has ${plural(most, "message")}.`;
  return least > 1 ? `${who} Write at least ${least} messages.` : who;
}

/** What it is about, always in view, and how far it is. */
function Topic({
  topic,
  count,
  least,
  most,
  talking,
}: {
  topic?: string;
  count: number;
  least: number;
  most: number;
  talking: boolean;
}) {
  const [all, setAll] = useState(false);
  const far = !talking
    ? plural(count, "message")
    : count < least
      ? `${count} of at least ${least}`
      : `${count} of ${most}`;
  return (
    <header className="shrink-0 border-b">
      <div className={cn(COLUMN, "flex items-baseline gap-4 py-3")}>
        <button
          type="button"
          onClick={() => setAll(!all)}
          aria-expanded={all}
          className={cn(
            "min-w-0 flex-1 rounded-xs text-left font-[600] text-body leading-5.5",
            !all && "line-clamp-2",
          )}
        >
          {topic || "Free conversation"}
        </button>
        <span className="num shrink-0 text-caption text-ink-3" title="Messages">
          {far}
        </span>
      </div>
    </header>
  );
}

/** Where answers are read from: their beginning, with the message above it unless it is long. */
function startOf(pane: HTMLElement): number {
  const turn = [...pane.querySelectorAll<HTMLElement>("[data-turn]")].at(-1);
  const answer = turn?.querySelector("[data-turn-answers]");
  if (!turn || !answer) return Number.POSITIVE_INFINITY;
  const top = (element: Element) =>
    element.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
  const [asked, answers] = [top(turn), top(answer)];
  return answers - asked < pane.clientHeight * 0.4 ? asked : answers - 24;
}

/**
 * Keeps the end in view while it grows, but only for somebody who is there. Who scrolls up to
 * read stays where they are, until they go on themselves. Answers that are longer than the screen
 * stop at their beginning, where people start to read them.
 */
function useBottom(
  pane: RefObject<HTMLDivElement | null>,
  step: string,
  enabled: boolean,
  /** Answers are read, so their beginning is where to be. Otherwise it is their end. */
  reading: boolean,
) {
  const content = useRef<HTMLDivElement>(null);
  const isThere = useRef(enabled);
  const target = useRef<() => number>(() => 0);
  target.current = () => {
    const { scrollHeight, clientHeight } = pane.current!;
    const end = scrollHeight - clientHeight;
    return reading ? Math.min(end, startOf(pane.current!)) : end;
  };
  const left = useRef(0);
  const go = (always: boolean) => {
    const at = pane.current!;
    // Who has read on below the beginning is not pulled back when more words arrive.
    if (!always && at.scrollTop > left.current + 1 && at.scrollTop > target.current()) return;
    at.scrollTop = target.current();
    left.current = at.scrollTop;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: every step of the person goes to the end
  useEffect(() => {
    if (!enabled) return;
    isThere.current = true;
    go(true);
  }, [step, enabled]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: everything it reads is in a ref
  useEffect(() => {
    const watch = new ResizeObserver(() => isThere.current && go(false));
    watch.observe(pane.current!);
    watch.observe(content.current!);
    return () => watch.disconnect();
  }, []);
  const onScroll = () => {
    isThere.current = enabled && pane.current!.scrollTop > target.current() - 48;
  };
  return { content, onScroll };
}
