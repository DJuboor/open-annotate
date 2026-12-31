/**
 * One turn: what the person wrote, and what the models answered. While it is judged the answers
 * stand next to each other. Then the one that the conversation goes on with stays, and the others
 * fold away.
 */
import { PenLine, RotateCcw, Undo2, UnfoldHorizontal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { comparedInWords } from "@/lib/labels";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Notice, Textarea, TextButton, Tooltip, toastError } from "@/ui";
import { Asks } from "../chat/Asks";
import { Different, Reading } from "../chat/Body";
import { letter, type Part } from "../chat/content";
import { ChatProvider, useAnswers, useChat, useFocus, useReveal } from "../chat/context";
import { difference } from "../chat/diff";
import { inWords } from "../chat/others";
import { useEditor } from "../context";
import { useSmall } from "../Frame";
import { ChoiceButton } from "../panels/fields";
import { answered, goesOnWith, isWriting } from "../turns";
import type { Turn } from "../types";
import { drawable } from "./arriving";
import { partsOfTurn, verdictOn } from "./parts";
import type { Talk } from "./talk";

type Answer = Turn["responses"][number];
const COLUMN = "mx-auto w-full max-w-[47rem] px-5";
const WIDE = "mx-auto w-full max-w-[82rem] px-5";

export function TurnView({
  talk,
  turn,
  number,
  isLast,
  talking,
  open: usual,
  settled,
}: {
  talk: Talk;
  turn: Turn;
  number: number;
  isLast: boolean;
  /** This person holds the conversation. Otherwise they read it. */
  talking: boolean;
  /** Whether all answers show, until somebody says otherwise. */
  open: boolean;
  /** It is judged, and known how the conversation goes on. */
  settled: boolean;
}) {
  const chat = useChat();
  const { flow } = chat;
  const schema = useEditor((s) => s.workspace.label_schema);
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const canRewrite = useEditor((s) => s.workspace.project.workflow.talk?.rewrite ?? true);
  const rewriting = useStore(talk.store, (s) => (isLast ? s.rewriting : null));
  const offline = useStore(talk.store, (s) => s.offline && isLast);
  const [asked, setAsked] = useState<boolean | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: what comes next starts as usual
  useEffect(() => setAsked(null), [usual]);

  const given = answered(turn);
  const writing = isWriting(turn);
  const on = goesOnWith(schema, turn, number, labels);
  const chosen = turn.responses.find((r) => r.id === on);
  const foldable = settled && !!chosen && turn.responses.length > 1;
  const open = writing || !chosen || (foldable ? (asked ?? usual) : usual && !settled);
  const all = turn.responses.length > 1 && open;
  const parts = partsOfTurn(flow.parts, number);
  const own = parts.find((p) => p.id === `turns/${number}`);
  const alone = given.length === 1;
  // What was said about the only answer: one line, once the conversation has gone on.
  const saidInShort = useAnswers((a) => {
    if (!alone || isLast || usual || asked) return "";
    return parts
      .flatMap((p) => flow.asks(p))
      .filter((q) => a.has(q.key))
      .map(({ question, key }, i) => {
        const value = inWords(question, a.get(key)!.value, String, null);
        return i ? value : `${question.title} ${value}`;
      })
      .join(" · ");
  });
  const verdict = useAnswers((a) => {
    const said = verdictOn(own, a);
    if (!said) return "";
    const [first, second] = given.map((r) => letter(turn.responses.indexOf(r)));
    return comparedInWords(said.question, said.value, [first!, second!]);
  });
  const mustChoose =
    talking && isLast && !writing && given.length > 1 && !on && parts.every((p) => !compared(p));
  const canChange = talking && isLast && !writing;

  const inTurn = useMemo(
    () => ({
      ...chat,
      content: { topic: null, messages: [], responses: given, context: [], reference: null },
      order: turn.responses,
    }),
    [chat, given, turn],
  );

  const choose = (id: string) => void talk.choose(id).catch(toastError);
  const rewrite = () => talk.rewrite(turn.rewritten ?? chosen?.content ?? "");
  const takeBack = () => void talk.takeBack().catch(toastError);
  const failed = canChange ? turn.responses.filter((r) => r.state === "failed") : [];
  useShortcuts(
    [
      {
        keys: "o",
        label: open ? "Fold the other answers away" : "Show the other answers",
        group: "Conversation",
        run: () => setAsked(!open),
      },
    ],
    isLast && foldable && rewriting === null,
  );
  useShortcuts(
    [{ keys: "e", label: "Write a better answer", group: "Conversation", run: rewrite }],
    canChange && settled && canRewrite && !!chosen && rewriting === null,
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
    canChange,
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
    failed.length > 0,
  );
  useShortcuts(
    given.map((r, i) => ({ keys: String(i + 1), run: () => choose(r.id) })),
    mustChoose,
    true,
  );

  const many = turn.responses.length > 2 ? `all ${turn.responses.length} answers` : "both answers";
  const tools = (foldable || (canChange && settled && canRewrite)) &&
    !writing &&
    rewriting === null && (
      <div className="-ml-2.5 mt-3 flex flex-wrap items-center gap-1 text-ink-2 print:hidden">
        {foldable && (
          <Tooltip
            content={open ? "Fold them away" : "Show all answers"}
            keys={isLast ? "o" : undefined}
          >
            <Button
              size="xs"
              variant="ghost"
              icon={UnfoldHorizontal}
              aria-expanded={open}
              onClick={() => setAsked(!open)}
            >
              {open ? "Show only the chosen one" : verdict || `Show ${many}`}
              {!open && verdict && <span className="font-normal text-ink-3">Show {many}</span>}
            </Button>
          </Tooltip>
        )}
        {canChange && settled && canRewrite && chosen && (
          <Tooltip content="Write it as it should be" keys="e">
            <Button size="xs" variant="ghost" icon={PenLine} onClick={rewrite}>
              {turn.rewritten ? "Change your answer" : "Write a better answer"}
            </Button>
          </Tooltip>
        )}
      </div>
    );

  return (
    <ChatProvider value={inTurn}>
      <section data-turn={number} aria-label={`Message ${number + 1}`} className="pt-8">
        {turn.message !== null && (
          <div className={COLUMN}>
            <div
              data-part={`turns/${number}`}
              className="ml-auto w-fit max-w-[88%] rounded-lg rounded-tr-xs bg-ground px-4 py-2.5"
            >
              <Reading text={turn.message} />
            </div>
            {isLast && talking && rewriting === null && (
              <div className={cn("mt-1 flex justify-end print:hidden", writing && "invisible")}>
                <Tooltip content="Take your last message back" keys="shift+backspace">
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={Undo2}
                    onClick={takeBack}
                    className="text-ink-3"
                  >
                    Take back
                  </Button>
                </Tooltip>
              </div>
            )}
          </div>
        )}
        {offline && (
          <p className={cn(COLUMN, "mt-3 text-warn")} role="status">
            No connection. It goes on by itself as soon as the server answers.
          </p>
        )}
        {all ? (
          <>
            <div className={cn(WIDE, "@container mt-6 max-md:px-0")}>
              <Answers
                {...{ talk, turn, parts, canChange }}
                chosen={settled ? on : undefined}
                onChoose={canChange && settled && !turn.rewritten ? choose : undefined}
              />
            </div>
            {turn.rewritten && rewriting === null && chosen && (
              <div className={cn(COLUMN, "mt-6")}>
                <Rewritten text={turn.rewritten} before={chosen.content} />
              </div>
            )}
          </>
        ) : (
          <div className={cn(COLUMN, "mt-6 animate-fade")}>
            {turn.rewritten && rewriting === null && chosen ? (
              <Rewritten text={turn.rewritten} before={chosen.content} fresh={isLast} />
            ) : (
              rewriting === null && (
                <One {...{ talk, number, canChange }} response={chosen ?? turn.responses[0]!} />
              )
            )}
            {saidInShort && (
              <Tooltip content="Change what you said">
                <Button
                  size="xs"
                  variant="ghost"
                  className="mt-2 -ml-2.5 h-auto max-w-full whitespace-normal py-1.5 text-left text-ink-2"
                  onClick={() => setAsked(true)}
                >
                  {saidInShort}
                </Button>
              </Tooltip>
            )}
          </div>
        )}
        {rewriting !== null && chosen && (
          <div className={cn(COLUMN, "mt-6")}>
            <Rewrite talk={talk} text={rewriting} response={chosen.id} />
          </div>
        )}
        {mustChoose && (
          <div className={cn(WIDE, "mt-5 flex flex-wrap items-center gap-2")}>
            <span className="mr-1 font-[560]">Which answer does it go on with?</span>
            {given.map((r, i) => (
              <ChoiceButton key={r.id} pressed={false} number={i + 1} onClick={() => choose(r.id)}>
                {letter(turn.responses.indexOf(r))}
              </ChoiceButton>
            ))}
          </div>
        )}
        {alone &&
          !saidInShort &&
          rewriting === null &&
          parts
            .filter((p) => p.id === `turns/${number}/responses/${chosen?.id}`)
            .map((p) => (
              <Judging
                key={p.id}
                part={p}
                alone
                stays={talking && isLast && !own?.questions.length}
              />
            ))}
        {own && own.questions.length > 0 && (open || (alone && !saidInShort)) && (
          <Judging part={own} alone={!all} stays={all || (talking && isLast)} />
        )}
        {tools && <div className={all ? WIDE : COLUMN}>{tools}</div>}
        {readOnly && !talking && !chosen && !writing && (
          <p className={cn(COLUMN, "mt-3 text-ink-3")}>Nobody has chosen an answer here.</p>
        )}
      </section>
    </ChatProvider>
  );
}

const compared = (part: Part): boolean =>
  part.questions.some((a) => a.question.type === "preference" || a.question.type === "ranking");

/** The questions about a turn. They stay at the lower edge while the answers above are read. */
function Judging({
  part,
  alone,
  stays = true,
}: {
  part: Part;
  /** There is one answer, as wide as the messages. */
  alone: boolean;
  /** Not in short turns that somebody reads one after the other: the next question would show. */
  stays?: boolean;
}) {
  return (
    <div
      data-over-end={stays || undefined}
      className={cn(
        "mt-4 py-2",
        stays && "sticky bottom-0 z-10 max-h-[46dvh] overflow-y-auto bg-canvas",
        !alone && "border-t",
      )}
    >
      <div className={alone ? COLUMN : WIDE}>
        <Asks part={part} wide={!alone} className="-mx-2.5" />
      </div>
    </div>
  );
}

/** From which width on this many answers fit. In a row that scrolls, short ones would not stay. */
const FITS: Record<number, string> = {
  2: "md:overflow-x-visible",
  3: "md:@min-[51rem]:overflow-x-visible",
  4: "md:@min-[68rem]:overflow-x-visible",
};

/** All answers next to each other. On a phone the next one looks in from the side. */
function Answers({
  talk,
  turn,
  parts,
  canChange,
  chosen,
  onChoose,
}: {
  talk: Talk;
  turn: Turn;
  parts: Part[];
  canChange: boolean;
  /** Which one the conversation goes on with, once that is known. */
  chosen?: string;
  onChoose?: (id: string) => void;
}) {
  const waits = turn.responses.some((r) => r.state === "writing");
  return (
    <div
      tabIndex={-1}
      className={cn(
        "-mx-2.5 px-2.5 grid snap-x snap-mandatory auto-cols-[minmax(17rem,1fr)] max-md:auto-cols-[87%] grid-flow-col grid-rows-[auto_minmax(0,1fr)_auto] overflow-x-auto outline-none [scrollbar-width:none] max-md:mx-0 max-md:scroll-px-5 max-md:px-5",
        FITS[turn.responses.length],
      )}
    >
      {turn.responses.map((response, i) => (
        <OneOfMany
          key={response.id}
          {...{ talk, response, canChange }}
          name={letter(i)}
          part={parts.find((p) => p.id.endsWith(`/responses/${response.id}`))}
          isChosen={chosen === response.id}
          others={waits && response.state === "done" ? turn.responses.length - 1 : 0}
          onChoose={
            onChoose && chosen !== response.id && response.state === "done"
              ? () => onChoose(response.id)
              : undefined
          }
        />
      ))}
    </div>
  );
}

/** Keeps a short answer on the screen while the longer one next to it is read to its end. */
function useStaysInView() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const [body, pane] = [ref.current!, ref.current!.closest<HTMLElement>("[data-scroll]")!];
    const place = () => {
      const free = pane.clientHeight - 140; // the question about both stands below them
      body.style.top = `${Math.min(16, free - body.offsetHeight)}px`;
    };
    const watch = new ResizeObserver(place);
    watch.observe(body);
    watch.observe(pane);
    return () => watch.disconnect();
  }, []);
  return ref;
}

function OneOfMany({
  talk,
  response,
  name,
  part,
  isChosen,
  others,
  canChange,
  onChoose,
}: {
  talk: Talk;
  response: Answer;
  name: string;
  part?: Part;
  isChosen: boolean;
  /** How many answers stand next to it, while not all of them are complete. */
  others: number;
  canChange: boolean;
  onChoose?: () => void;
}) {
  const { flow } = useChat();
  const active = useFocus((f) => !!part && f.part === part.id);
  const small = useSmall();
  // On a phone the next answer has not been read yet. Elsewhere it stood next to this one.
  const ref = useReveal<HTMLElement>(active && small, "start");
  const body = useStaysInView();
  return (
    <article
      ref={ref}
      aria-label={`Answer ${name}`}
      data-part={part?.id}
      onClickCapture={() => part && flow.read(part.id)}
      className="row-span-3 grid min-w-0 snap-start grid-cols-1 grid-rows-subgrid border-l px-5 first:border-l-0 first:pl-0 last:pr-0 max-md:first:pl-0"
    >
      <header className="flex min-h-7 items-center gap-2.5 pb-3">
        <span
          className={cn(
            "grid size-7 shrink-0 place-items-center rounded-sm font-[640] text-body transition-colors",
            isChosen ? "bg-accent text-on-accent" : "bg-pressed text-ink",
          )}
        >
          {name}
        </span>
        {isChosen && <span className="text-caption text-ink-2">It goes on with this one</span>}
        {onChoose && (
          <TextButton className="text-caption pointer-coarse:py-3" onClick={onChoose}>
            Go on with this one
          </TextButton>
        )}
        {others > 0 && (
          <span className="text-caption text-ink-3">
            Complete. {others > 1 ? "Others are" : "The other is"} still being written
          </span>
        )}
        <FromModel response={response} />
      </header>
      {/* This box ends above the questions, so the text that stays in view stops there. */}
      <div className="min-w-0">
        <div ref={body} className="md:sticky">
          <AnswerBody {...{ talk, response, canChange }} />
        </div>
      </div>
      <div className="min-w-0">
        {!!part?.questions.length && <Asks part={part} className="-mx-2.5 mt-4" />}
      </div>
    </article>
  );
}

function One({
  talk,
  response,
  canChange,
}: {
  talk: Talk;
  number: number;
  response: Answer;
  canChange: boolean;
}) {
  return (
    <article aria-label="Answer">
      {response.model && (
        <div className="mb-1.5">
          <FromModel response={response} />
        </div>
      )}
      <AnswerBody {...{ talk, response, canChange }} />
    </article>
  );
}

/** Which model it was, for those who may know. */
function FromModel({ response }: { response: Answer }) {
  const { model, version, tokens, ms } = response;
  if (!model) return null;
  const more = [tokens && `${count(tokens)} tokens`, ms && `${(ms / 1000).toFixed(1)} s`].filter(
    Boolean,
  );
  return (
    <span className="min-w-0 truncate text-caption text-ink-3" title={version ?? undefined}>
      <span className="font-[560] text-ink-2">{model}</span>
      {more.length > 0 && ` · ${more.join(" · ")}`}
    </span>
  );
}

function AnswerBody({
  talk,
  response,
  canChange,
}: {
  talk: Talk;
  response: Answer;
  canChange: boolean;
}) {
  const thinks = useStore(talk.store, (s) => s.thinking.has(response.id));
  const { state, content, problem, cut, error } = response;
  const text = state === "writing" ? drawable(content) : content;
  return (
    <div className="min-w-0 max-w-[72ch]" aria-busy={state === "writing"}>
      {text && <Reading text={text} />}
      {state === "writing" && (
        <p className={cn("flex h-6 items-center gap-2 text-ink-3", text && "mt-1")} role="status">
          <span aria-hidden className="size-2 animate-pulse rounded-full bg-accent" />
          {!text && <span className="text-small">{thinks ? "Thinking" : "Waiting for words"}</span>}
          {text && <span className="sr-only">Still writing</span>}
        </p>
      )}
      {state === "failed" && (
        <Notice
          tone="warn"
          className={cn(text && "mt-4")}
          title={problem ?? "This model did not answer"}
          action={
            canChange && (
              <Tooltip content="Ask the same again" keys="r">
                <Button size="sm" icon={RotateCcw} onClick={() => void talk.again(response.id)}>
                  Ask again
                </Button>
              </Tooltip>
            )
          }
        >
          {error}
        </Notice>
      )}
      {state === "done" && cut && (
        <p className="mt-3 text-caption text-ink-3">
          It ends here because it reached the greatest length.
        </p>
      )}
    </div>
  );
}

/** The better answer of the person, with the words marked that the model did not say. */
function Rewritten({
  text,
  before,
  fresh = false,
}: {
  text: string;
  before: string;
  /** It was written a moment ago. */
  fresh?: boolean;
}) {
  const [asked, setAsked] = useState<boolean | null>(null);
  const marked = asked ?? fresh;
  const ranges = useMemo(() => difference(before, text)[1], [before, text]);
  return (
    <article aria-label="Better answer">
      <div className="mb-1.5 flex items-center gap-3 text-caption">
        <span className="flex items-center gap-1.5 font-[560] text-ink-2">
          <PenLine className="size-3.5" aria-hidden /> Rewritten by a person
        </span>
        {ranges.length > 0 && (
          <TextButton
            aria-pressed={marked}
            className="text-caption pointer-coarse:py-3"
            onClick={() => setAsked(!marked)}
          >
            {marked ? "Hide what changed" : "Show what changed"}
          </TextButton>
        )}
      </div>
      {marked && ranges.length > 0 ? (
        <Different text={text} ranges={ranges} />
      ) : (
        <Reading text={text} />
      )}
    </article>
  );
}

function Rewrite({ talk, text, response }: { talk: Talk; text: string; response: string }) {
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const area = field.current?.querySelector("textarea");
    area?.focus({ preventScroll: true });
    area?.setSelectionRange(area.value.length, area.value.length);
    field.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const save = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      await talk.choose(response, text.trim());
      talk.rewrite(null);
    } catch (error) {
      toastError(error);
    }
    setBusy(false);
  };
  useShortcuts(
    [
      {
        keys: "mod+enter",
        label: "Save the better answer",
        group: "Conversation",
        inFields: true,
        run: () => void save(),
      },
      { keys: "escape", inFields: true, run: () => talk.rewrite(null) },
    ],
    true,
    true,
  );
  return (
    <div ref={field}>
      <Textarea
        aria-label="Better answer"
        rows={1}
        value={text}
        onChange={(e) => talk.rewrite(e.target.value)}
        className="max-h-none rounded-lg px-4 py-3.5 text-reading leading-[1.65]"
      />
      <div className="mt-3 flex gap-2">
        <Tooltip content="The conversation goes on with your answer" keys="mod+enter">
          <Button
            variant="primary"
            loading={busy}
            disabled={!text.trim()}
            onClick={() => void save()}
          >
            Save this answer
          </Button>
        </Tooltip>
        <Tooltip content="Keep the answer of the model" keys="escape">
          <Button onClick={() => talk.rewrite(null)}>Cancel</Button>
        </Tooltip>
      </div>
    </div>
  );
}
