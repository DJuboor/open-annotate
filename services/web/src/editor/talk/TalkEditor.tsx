/**
 * Holding a conversation with one or more models. People write, the models answer next to each
 * other, people judge the answers, and the conversation goes on with the better one.
 */
import { ListChecks, Pilcrow } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, loadMarkdown, toast, toastError } from "@/ui";
import { Asks } from "../chat/Asks";
import { useKept } from "../chat/ChatEditor";
import { StepRow } from "../chat/Conversation";
import { readContent, stepsOf } from "../chat/content";
import { type Chat, ChatProvider } from "../chat/context";
import { answersOf, Flow, isOpen } from "../chat/flow";
import { Keys } from "../chat/keys";
import { Opening } from "../chat/Opening";
import { useEditor, useProblems, useSession } from "../context";
import { Divider, EditorFrame, type First, useEditorActions, useSmall } from "../Frame";
import { TextSize } from "../text/TextEditor";
import { goesOnWith, isWriting } from "../turns";
import { Composer } from "./Composer";
import { compares, partsOfTurn, partsOfTurns } from "./parts";
import { TurnView } from "./TurnView";
import { Talk } from "./talk";

loadMarkdown();
const COLUMN = "mx-auto w-full max-w-[47rem] px-5";

export function TalkEditor() {
  const session = useSession();
  const { item, label_schema: schema, project, work } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const rules = project.workflow.talk!;
  const [least, most] = [rules.min_turns ?? 1, rules.max_turns ?? 10];
  const talking = !readOnly && work?.stage === "annotate";
  const small = useSmall();
  const actions = useEditorActions();

  const [talk] = useState(() => new Talk(session, rules.answers ?? 2));
  useEffect(() => {
    talk.start();
    return () => talk.close();
  }, [talk]);
  const turns = useStore(talk.store, (s) => s.turns);
  const ended = useStore(talk.store, (s) => s.ended);
  const rewriting = useStore(talk.store, (s) => s.rewriting !== null);
  const labels = useEditor((s) => s.labels);

  const content = useMemo(() => readContent(item.content), [item]);
  const topic = content.topic?.trim();
  const questions = useMemo(() => schema.questions ?? [], [schema]);
  const hasEnd = questions.some((q) => (q.scope ?? "item") === "item" && !compares(q));
  const whole = hasEnd && (ended || !talking);

  // The questions are others when a turn comes or goes, and not with every word of an answer.
  const shape = turns.map((t) => t.responses.map((r) => r.state).join()).join(";");
  // biome-ignore lint/correctness/useExhaustiveDependencies: shape stands for the turns
  const flow = useMemo(() => {
    const parts = partsOfTurns(turns, questions, whole);
    const flow = new Flow(session, parts, parts, ["A", "B"]);
    const { answers } = flow;
    const isLeft = parts.some((p) =>
      flow.asks(p).some((a) => a.question.required && isOpen(a, answers)),
    );
    // Keys belong to what is newest, and not to a turn that was judged long ago.
    const newest = parts.findLast((p) => p.questions.length);
    if (!isLeft && newest) flow.touch(newest.id);
    return flow;
  }, [shape, questions, whole, session]);

  const [formatted, setFormatted] = useKept("formatted", true);
  const chat = useMemo(
    (): Chat => ({
      flow,
      content,
      order: [],
      questions,
      lead: null,
      names: [],
      formatted,
      marking: false,
    }),
    [flow, content, questions, formatted],
  );

  const last = turns.length - 1;
  const writing = last >= 0 && isWriting(turns[last]!);
  const answers = answersOf(labels);
  const parts = partsOfTurn(flow.parts, last);
  const asked = parts.flatMap((p) => flow.asks(p));
  const left = asked.filter((a) => isOpen(a, answers));
  const goesOn = last < 0 || !!goesOnWith(schema, turns[last]!, last, labels);
  // The next message can be written: the last turn is judged, and it is known how it goes on.
  const settled = !writing && goesOn && !left.some((a) => a.question.required);
  const canWrite = talking && settled && !(whole && ended) && !rewriting;
  // Something that may be said, but does not have to, keeps the answers open for a while.
  // So does a model that failed: whoever talks decides whether to ask it again.
  const failed = turns[last]?.responses.some((r) => r.state === "failed");
  // And a question with more than one answer: nobody knows after the first whether more follow.
  const several = asked.some((a) => a.question.type === "multiselect");
  const folds = settled && !failed && !several && !left.some((a) => a.question.type !== "text");

  // Submitting goes to the question that its message names.
  const reminded = useEditor((s) => s.reminded);
  const [missing] = useProblems();
  const seen = useRef(reminded);
  useEffect(() => {
    if (!reminded || seen.current === reminded || !missing || missing.annotation_id) return;
    if (flow.goToQuestion(missing.field)) seen.current = reminded;
    else if (!missing.field.includes("@")) talk.end(true);
  }, [reminded, missing, flow, talk]);

  const more = least - turns.length;
  const first: First | undefined =
    !talking || (ended && whole) || (!hasEnd && more <= 0)
      ? undefined
      : {
          label: hasEnd ? "End the conversation" : "Submit",
          wait: rewriting
            ? "Save your better answer first"
            : more > 0
              ? `${plural(more, "more message")} before it can end`
              : writing
                ? "Wait until all answers are complete"
                : settled
                  ? undefined
                  : "Judge the last answers first",
          run: () => {
            if (rewriting) toast("Save your better answer first");
            else if (more > 0) toast(`Write ${plural(more, "more message")} before you end it`);
            else if (writing) toast("Wait until all answers are complete");
            else if (!settled) flow.nextOpen();
            else talk.end(true);
          },
        };

  const bottom = useBottom(
    [turns.length, settled, ended, rewriting].join(),
    talking,
    !settled || !!failed,
  );
  useShortcuts([
    {
      keys: "f",
      label: formatted ? "Show every character" : "Show formatted text",
      group: "Reading",
      run: () => setFormatted(!formatted),
    },
  ]);

  const isEmpty = !turns.length && !content.messages.length;
  return (
    <ChatProvider value={chat}>
      <EditorFrame
        first={first}
        thumb={() => null}
        bar={
          <>
            <IconButton
              icon={Pilcrow}
              label={formatted ? "Show every character" : "Show formatted text"}
              keys="f"
              pressed={!formatted}
              onClick={() => setFormatted(!formatted)}
            />
            <TextSize />
            <Divider vertical />
            <IconButton
              icon={ListChecks}
              label="Next open question"
              keys="n"
              onClick={() => flow.nextOpen()}
            />
          </>
        }
      >
        {!writing && <Keys differing={NONE} />}
        <div
          data-chat
          data-layout="talk"
          className="flex h-full flex-col bg-canvas [font-feature-settings:'calt'_0] [font-variant-ligatures:none]"
        >
          {!isEmpty && (
            <Topic topic={topic} count={turns.length} least={least} most={most} live={talking} />
          )}
          <div
            ref={bottom.pane}
            data-scroll
            onScroll={bottom.onScroll}
            className={cn(
              "min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]",
              isEmpty && "grid",
            )}
          >
            <div ref={bottom.content} className={cn("pb-6", isEmpty && "my-auto pt-6")}>
              {isEmpty && (
                <Opening title={topic || "Talk about whatever you like"}>
                  {talking ? howItGoes(rules.answers ?? 2, least, most) : "Nothing was said yet."}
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
                  talk={talk}
                  turn={turn}
                  number={i}
                  isLast={i === last}
                  talking={talking}
                  open={!talking || (i === last && !folds)}
                  settled={i < last || settled}
                />
              ))}
              {whole && (
                <section className={cn(COLUMN, "animate-rise pt-10")} data-part="item">
                  <h2 className="pb-1.5 font-[620] text-heading">The whole conversation</h2>
                  <Asks part={flow.parts.find((p) => p.id === "item")!} className="-mx-2.5" />
                  {talking && (
                    <div className="mt-4 flex flex-wrap gap-2">
                      {!small && (
                        <Button
                          variant="primary"
                          size="lg"
                          onClick={() => void actions.submit().catch(toastError)}
                        >
                          Submit
                        </Button>
                      )}
                      {turns.length < most && (
                        <Button size="lg" onClick={() => talk.end(false)}>
                          Go on talking
                        </Button>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>
          </div>
          {canWrite && turns.length < most && (
            <Composer
              talk={talk}
              ready={folds}
              className={cn(isEmpty && !small && "mb-[18vh]")}
              first={isEmpty}
            />
          )}
          {canWrite && turns.length >= most && (
            <p className={cn(COLUMN, "border-t py-4 text-ink-2")}>
              This conversation has {plural(most, "message")}, the most it can have.
            </p>
          )}
        </div>
      </EditorFrame>
    </ChatProvider>
  );
}

const NONE: ReadonlySet<string> = new Set();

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
  live,
}: {
  topic?: string;
  count: number;
  least: number;
  most: number;
  live: boolean;
}) {
  const [all, setAll] = useState(false);
  const far = !live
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
  const answer = turn?.querySelector("article");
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
function useBottom(step: string, enabled: boolean, reading: boolean) {
  const pane = useRef<HTMLDivElement>(null);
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
  return { pane, content, onScroll };
}
