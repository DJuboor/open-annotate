/** The questions about one part of a chat item, for the place where that part stands. */
import { ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { steps } from "@/lib/labels";
import { Textarea, TextButton } from "@/ui";
import { useEditor, useProblems, useSession } from "../context";
import { isScale, ValueField } from "../panels/fields";
import { Gone, Reason, Suggested } from "../panels/Questions";
import { isSuggested } from "../required";
import type { Question } from "../types";
import type { Asked, Part } from "./content";
import { useAnswers, useChat, useFocus, useLabeling, useReveal } from "./context";
import { byAnswer, disputed, inWords, type Said, useOthers } from "./others";
import { isCriterion, scoreOf, scoreText, weightText } from "./score";
import { Preference, Ranking, Verdict } from "./Verdict";
import { useWords } from "./words";

export function Asks({
  part,
  only,
  wide,
  folds,
  lead,
  className,
}: {
  part: Part;
  /** Which of the questions stand here, when some have another place. */
  only?: (asked: Asked) => boolean;
  /**
   * Two next to each other, below a comparison that takes the whole width. In a row there are up
   * to three, because what is compared needs the height.
   */
  wide?: boolean | "row";
  /** Below texts that need the room: only the question in focus is open, the others are a line. */
  folds?: boolean;
  /** The question whose words stand above all messages, so here only its buttons are needed. */
  lead?: Question | null;
  className?: string;
}) {
  const { flow } = useChat();
  // What is asked depends on the answers, so list the keys to draw again only when they change.
  const keys = useAnswers(() =>
    flow
      .asks(part)
      .map((a) => a.key)
      .join("\n"),
  );
  const here = useFocus(() => flow.asked?.key);
  const asks = part.questions.filter((a) => keys.split("\n").includes(a.key) && (!only || only(a)));
  if (!asks.length) return null;
  const row = wide === "row" && asks.length <= 3;
  // Short steps stay close to each other when what is asked about each takes one line.
  const line = !!lead && asks.length === 2 && asks.every(isBrief);
  // One heading above everything says nothing that the place does not say already.
  const headed =
    new Set(asks.map((a) => a.question.group)).size > 1 ||
    asks.some((a) => isCriterion(a.question));
  return (
    <div className={cn("@container text-small", className)} data-asks={part.id}>
      <div
        className={cn(
          !wide && "space-y-px",
          line && "@md:flex @md:space-y-0 @md:[&>:last-child]:flex-1",
          wide && "@3xl:grid @3xl:gap-x-4",
          wide && (row ? "@3xl:grid-flow-col @3xl:auto-cols-fr" : "@3xl:grid-cols-2"),
        )}
      >
        {asks.map((asked, i) => {
          const { group } = asked.question;
          return (
            <div
              key={asked.key}
              className={cn(
                row
                  ? "@container"
                  : (folds
                      ? asked.key === here || asks.length === 1
                      : ["preference", "ranking"].includes(asked.question.type)) &&
                      "@3xl:col-span-2",
              )}
            >
              {headed && group && group !== asks[i - 1]?.question.group && (
                <h3
                  className={cn(
                    "flex items-baseline justify-between gap-2 px-2.5 pb-1 font-semibold",
                    i > 0 ? "pt-3" : "pt-1.5",
                  )}
                >
                  <span>
                    {group}
                    {allOptional(asks, group) && (
                      <span className="font-normal text-ink-3"> (optional)</span>
                    )}
                  </span>
                  <GroupScore part={part} group={group} />
                </h3>
              )}
              <Ask
                part={part}
                asked={asked}
                many={folds || asks.length > 4}
                folds={folds}
                said={asked.question === lead}
                saysOptional={!headed || !group || !allOptional(asks, group)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Said once above them, and not with each. */
const allOptional = (asks: Asked[], group: string): boolean => {
  const own = asks.filter((a) => a.question.group === group);
  return own.length > 1 && own.every((a) => !a.question.required);
};

function GroupScore({ part, group }: { part: Part; group: string }) {
  const criteria = part.questions
    .map((a) => a.question)
    .filter((q) => q.group === group && isCriterion(q));
  const text = useAnswers((answers) => {
    const score = scoreOf(criteria, answers, part.id === "item" ? undefined : part.id);
    return score && scoreText(score);
  });
  return text && <span className="num font-normal text-caption text-ink-3">{text}</span>;
}

/** What needs little room stands on the line of its question when there is space for it. */
const isBrief = ({ question }: Asked) =>
  question.type === "boolean" ||
  question.type === "ranking" ||
  (question.type === "rating" && steps(question).length <= 5) ||
  (question.type === "select" && (question.options ?? []).map((o) => o.name).join("").length < 14);

function Ask({
  part,
  asked,
  many,
  folds,
  said,
  saysOptional,
}: {
  part: Part;
  asked: Asked;
  /** Its title stands somewhere else. */
  said: boolean;
  saysOptional: boolean;
  /** Among many questions, only the one in focus explains itself. */
  many: boolean;
  folds?: boolean;
}) {
  const { flow } = useChat();
  const session = useSession();
  const { question, key, target } = asked;
  const readOnly = useEditor((s) => s.readOnly);
  const wrong = useProblems().some((p) => p.field === key);
  const answer = useAnswers((a) => a.get(key));
  const suggested = useEditor((s) => isSuggested(answer, s.labels));
  const others = useOthers().get(key);
  const focused = useFocus(() => flow.asked?.key === key);
  const labeling = useLabeling();
  const active = focused && !labeling;
  const write = useFocus((f) => (f.question === key ? f.write : null));
  const move = useFocus((f) => (f.question === key ? f.move : 0));
  const ref = useReveal<HTMLFieldSetElement>(focused, "nearest");
  const noteAt = useRef<HTMLDivElement>(null);
  const valueAt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!move) return;
    const field = (write === "note" ? noteAt : valueAt).current?.querySelector<HTMLElement>(
      "textarea, input",
    );
    const typing = document.activeElement?.matches("textarea, input");
    if (write && field) {
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: "nearest" });
      // Another answer has mostly another reason: typing replaces the old one.
      if (write === "note") (field as HTMLTextAreaElement).select();
    } else if (typing) (document.activeElement as HTMLElement).blur();
  }, [move, write]);

  const change = (value: unknown) => flow.answer(asked, value);
  const brief = isBrief(asked);
  const scale = isScale(question);
  const says = [
    !question.required && saysOptional && "optional",
    question.explain && !answer && "with a reason",
  ].filter(Boolean);
  const more = says.length ? ` (${says.join(", ")})` : "";
  // What fits on a line with its buttons keeps them.
  const fits = scale || (brief && !others && !(question.explain && answer));
  // A field that many leave empty is a line everywhere until somebody goes to it.
  const unused = question.type === "text" && !question.required && !answer && !others;
  if ((folds || unused) && !focused && !fits)
    return <Folded asked={asked} more={more} wrong={wrong} />;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: only a click of the mouse leaves the focus there
    <fieldset
      ref={ref}
      aria-label={question.title}
      data-ask={key}
      data-active={active || undefined}
      // Not when the button goes down: another question would open, and this one would move away.
      onClickCapture={() => flow.touch(part.id, key)}
      onFocus={(e) => e.target.matches(":focus-visible") && flow.touch(part.id, key)}
      // The keys go on from here: Enter and Space do not press the same answer once more.
      onClick={(e) => e.detail > 0 && (e.target as Element).closest("button")?.blur()}
      className={cn(
        "rounded-md px-2.5 transition-colors duration-200",
        scale
          ? "py-px pointer-coarse:py-1.5"
          : folds && !focused
            ? "py-0.5"
            : many
              ? "py-1.5"
              : "py-2",
        active && !readOnly && "pointer-fine:bg-accent-soft/60",
      )}
    >
      <div
        className={cn(
          brief && (folds ? "flex items-start gap-3" : "@md:flex @md:items-start @md:gap-4"),
          scale && "grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-3",
        )}
      >
        <div
          className={cn(
            "mb-1.5 flex min-w-0 flex-1 items-start gap-2",
            brief && "@md:mb-0",
            question.type === "ranking" && "@md:flex-initial @3xl:mt-0.5",
            scale && "mb-0",
            said && "sr-only",
          )}
        >
          <div className={cn("min-w-0 flex-1", brief && "@md:py-1")}>
            <p className={cn("text-pretty font-[560] leading-snug", wrong && "text-bad")}>
              {question.title}
              <span className="font-normal text-ink-3">{more}</span>
              {suggested && <Suggested asked={asked} className="ml-2 align-middle" />}
            </p>
            {question.help && (focused || !many) && (
              // Where a phone shows only the top of its panel, the answers come first.
              <p className="mt-0.5 text-pretty text-caption text-ink-3 in-data-[size=peek]:hidden">
                {question.help}
              </p>
            )}
          </div>
          {question.type === "preference" && <Verdict question={question} value={answer?.value} />}
          {question.weight != null && !scale && (
            <span
              className={cn(
                "num mt-px shrink-0 text-right text-caption text-ink-3 leading-snug",
                brief && "@md:mt-1.5",
              )}
            >
              {weightText(question.weight)}
            </span>
          )}
        </div>
        <div ref={valueAt} className="min-w-0 shrink-0">
          <Gone question={question} value={answer?.value} />
          {question.type === "preference" ? (
            <Preference
              question={question}
              value={answer?.value}
              suggested={suggested}
              disabled={readOnly}
              numbered={active && !readOnly}
              set={change}
            />
          ) : question.type === "ranking" ? (
            <Ranking asked={asked} value={answer?.value} active={active} set={change} />
          ) : question.type === "text" ? (
            <Text asked={asked} value={(answer?.value as string | undefined) ?? ""} />
          ) : (
            <ValueField
              aria-label={question.title}
              field={question}
              value={answer?.value ?? null}
              disabled={readOnly}
              numbered={active && !readOnly}
              suggested={suggested}
              onChange={change}
            />
          )}
        </div>
      </div>
      <Reason asked={asked} />
      {question.explain && answer && (
        <div ref={noteAt}>
          <Textarea
            rows={1}
            aria-label={`Reason for ${question.title}`}
            placeholder="Why?"
            disabled={readOnly}
            value={answer.note ?? ""}
            onChange={(e) => session.explain(question.id, e.target.value, target)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey) return;
              e.preventDefault();
              if (answer.note) flow.advance();
            }}
            className="mt-2 scroll-my-2 px-2.5 py-1.5 text-small"
          />
        </div>
      )}
      {others && <SaidByOthers asked={asked} said={others} mine={answer?.value} />}
    </fieldset>
  );
}

/** A question that is not in focus below long texts: its words and its answer on one line. */
function Folded({ asked, more, wrong }: { asked: Asked; more: string; wrong: boolean }) {
  const { flow } = useChat();
  const { letterOf, compared } = useWords();
  const { question, key } = asked;
  const answer = useAnswers((a) => a.get(key));
  const suggested = useEditor((s) => isSuggested(answer, s.labels));
  const differ = disputed(useOthers(), [asked]).size > 0;
  return (
    <button
      type="button"
      aria-expanded={false}
      data-ask={key}
      onClick={() => flow.goToQuestion(key)}
      className="flex w-full min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-hover"
    >
      <ChevronDown aria-hidden className="-ml-1 size-3.5 shrink-0 text-ink-3" />
      <span className={cn("max-w-[70%] shrink-0 truncate font-[560]", wrong && "text-bad")}>
        {question.title}
        <span className="font-normal text-ink-3">{more}</span>
      </span>
      {suggested && <Suggested asked={asked} />}
      <span className="min-w-0 truncate text-ink-2">
        {answer && inWords(question, answer.value, letterOf, compared)}
        {answer?.note && <span className="text-ink-3"> · {answer.note}</span>}
      </span>
      {differ && <span className="shrink-0 font-[580] text-caption text-need-ink">differs</span>}
    </button>
  );
}

/** A longer answer in words. It may start from what a response says. */
function Text({ asked, value }: { asked: Asked; value: string }) {
  const { flow } = useChat();
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const { startsFor } = useWords();
  const starts = value || readOnly ? [] : startsFor(asked);
  return (
    <>
      <Textarea
        rows={2}
        aria-label={asked.question.title}
        disabled={readOnly}
        value={value}
        onChange={(e) => session.answer(asked.question.id, e.target.value, asked.target)}
        onKeyDown={(e) => {
          // With nothing to say, or when what a model wrote is right, it goes on.
          const isDone = !value || flow.suggested(asked);
          if (!isDone || e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey) return;
          e.preventDefault();
          flow.agree();
        }}
        className="scroll-my-2 px-2.5 py-1.5 text-small"
      />
      {starts.length > 0 && (
        <p className="mt-1 flex flex-wrap gap-x-3 text-caption">
          {starts.map(({ name, text }) => (
            <TextButton
              key={name}
              onClick={() => {
                session.answer(asked.question.id, text, asked.target);
                flow.edit(asked);
              }}
            >
              {name}
            </TextButton>
          ))}
        </p>
      )}
    </>
  );
}

function SaidByOthers({ asked, said, mine }: { asked: Asked; said: Said[]; mine: unknown }) {
  const { letterOf, compared } = useWords();
  const groups = byAnswer(said);
  const people = byAnswer(said.filter((s) => !s.who.isModel));
  const differ = asked.question.type !== "text" && people.length > 1;
  return (
    <div className="mt-2 text-caption" data-others={differ ? "differ" : "agree"}>
      {differ && <p className="mb-1 font-[580] text-need-ink">People do not agree</p>}
      <ul className="space-y-1">
        {groups.map(({ value, said }) => (
          <li key={JSON.stringify(value)}>
            <p className="text-pretty text-ink-3">
              <span
                className={cn(
                  "whitespace-pre-wrap font-[560] text-ink-2",
                  JSON.stringify(value) === JSON.stringify(mine) && "text-ink",
                )}
              >
                {inWords(asked.question, value, letterOf, compared)}
              </span>
              {" · "}
              {said.map((s) => s.who.name).join(", ")}
            </p>
            {reasonsOf(said).map(([note, names]) => (
              <p key={note} className="mt-0.5 whitespace-pre-wrap text-ink-2">
                “{note}”{names.length < said.length && ` ${names.join(", ")}`}
              </p>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Every reason once, with the people who gave it. */
function reasonsOf(said: Said[]): [note: string, names: string[]][] {
  const reasons = new Map<string, string[]>();
  for (const { note, who } of said)
    if (note) reasons.set(note, [...(reasons.get(note) ?? []), who.name]);
  return [...reasons];
}
