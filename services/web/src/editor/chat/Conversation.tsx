/** One conversation to read from top to bottom, with the questions about a part next to it. */
import { Fragment, type ReactNode, useMemo } from "react";
import { cn } from "@/lib/cn";
import { choicesOf } from "../panels/answerKeys";
import type { Question } from "../types";
import { Asks } from "./Asks";
import { StepBody } from "./Body";
import { openTopicOf, type Part, type Step, speakerOf, stepsOf, wordsOf } from "./content";
import { useAnswers, useAtThumb, useChat, useFocus, useReveal } from "./context";
import { flagOf } from "./flow";
import { Opening } from "./Opening";
import { ResponseBody, ScoreSoFar } from "./Responses";
import { ShortReference } from "./Sources";
import { Speaker } from "./Speaker";

export function Conversation({
  width,
  whole,
  reference,
}: {
  width: number;
  /** Ask about the whole conversation at its end, where no panel does. */
  whole: boolean;
  /** Show a short reference below the question, where no panel does. */
  reference: boolean;
}) {
  const { content, order, flow, lead } = useChat();
  const topic = openTopicOf(content);
  const asking = flow.parts.some((p) => p.questions.length && /^(mess|resp)/.test(p.id));
  const beside = asking && width >= 820;
  const item = whole && flow.parts.find((p) => p.id === "item");
  return (
    <div className="h-full overflow-y-auto" data-scroll>
      <div
        className={cn(
          "mx-auto px-5 pt-6 pb-16 max-md:pt-14",
          beside ? "max-w-[73rem]" : "max-w-[46rem]",
          lead && "md:pl-11", // room for the numbers of the steps
        )}
      >
        {topic && <Opening title={topic}>Nothing was said yet.</Opening>}
        <Steps beside={beside} reference={reference} />
        {order.map((response) => (
          <Row key={response.id} id={`responses/${response.id}`} beside={beside}>
            <div className="mb-1 flex items-baseline gap-2.5">
              <p className={NAME}>Response</p>
              <ScoreSoFar part={flow.parts.find((p) => p.id === `responses/${response.id}`)!} />
            </div>
            <ResponseBody response={response} />
          </Row>
        ))}
        {item && (
          <Whole>
            <Asks part={item} className="-mx-2.5" />
          </Whole>
        )}
      </div>
    </div>
  );
}

/** Everything that was said, each message with its questions. */
export function Steps({ beside, reference }: { beside: boolean; reference: boolean }) {
  const { content, lead } = useChat();
  const steps = useMemo(() => stepsOf(content.messages), [content]);
  // Where the first answer is given, below which the question need not be repeated.
  const asked = steps.findIndex((s) => s.message.role === "assistant");
  const start = steps.find((s) => s.message.role === "user") ?? steps[0];
  return (
    <>
      {lead && beside && <LeadQuestion question={lead} />}
      {steps.map((step, i) => (
        <Fragment key={step.index}>
          {lead && !beside && i === asked && <LeadWords question={lead} className="mt-7" />}
          <Row
            id={`messages/${step.index}`}
            beside={beside}
            lead={lead}
            number={lead ? i + 1 : undefined}
          >
            <StepRow
              step={step}
              goesOn={
                (!!lead && step.message.role === "assistant") ||
                (steps[i - 1] && speakerOf(steps[i - 1]!.message) === speakerOf(step.message))
              }
            />
            {step === start && <ShortReference inline={reference} className="mt-4" />}
          </Row>
        </Fragment>
      ))}
    </>
  );
}

/** The words of the question about every message. They stay in view above its buttons. */
function LeadQuestion({ question }: { question: Question }) {
  return (
    <div className="pointer-events-none sticky top-0 z-10 grid h-0 grid-cols-[minmax(0,44rem)_minmax(18rem,1fr)] gap-8 text-small">
      <span />
      <LeadWords question={question} className="-mt-6 h-fit bg-canvas px-2.5 pt-5 pb-3" />
    </div>
  );
}

function LeadWords({ question, className }: { question: Question; className?: string }) {
  return (
    <div className={className}>
      <p className="text-pretty font-[560] leading-snug">{question.title}</p>
      {question.help && (
        <p className="mt-0.5 text-pretty text-caption text-ink-3">{question.help}</p>
      )}
    </div>
  );
}

/** The questions about everything come last, once everything was read. */
function Whole({ children }: { children: ReactNode }) {
  const { flow } = useChat();
  const ref = useReveal<HTMLElement>(
    useFocus((f) => f.part === "item"),
    "start",
  );
  return (
    <section ref={ref} data-part="item" onClickCapture={() => flow.touch("item")} className="pt-10">
      <h2 className="mb-2 font-[620] text-heading">The whole conversation</h2>
      {children}
    </section>
  );
}

function Row({
  id,
  beside,
  lead,
  number,
  children,
}: {
  id: string;
  beside: boolean;
  lead?: Question | null;
  /** Which step it is, where the steps are short and close to each other. */
  number?: number;
  children: ReactNode;
}) {
  const { flow } = useChat();
  const part = flow.parts.find((p) => p.id === id)!;
  const active = useFocus((f) => f.part === id);
  const atThumb = !!useAtThumb(); // then what was answered stands here, and no buttons
  const asks = part.questions.length > 0;
  const end = useAnswers(() => flow.endBefore(part)?.id);
  const answered = useAnswers((a) => (lead ? a.get(`${lead.id}@${id}`)?.value : undefined));
  const flagged = useAnswers((a) => !!lead && flagOf(part, a)?.asked.question === lead);
  const ref = useReveal<HTMLElement>(active, "start");
  return (
    <section
      ref={ref}
      data-part={id}
      onClickCapture={() => (id.startsWith("responses/") ? flow.read(id) : flow.touch(id))}
      className={cn(
        "relative first:pt-0",
        lead && asks ? "pt-3" : "pt-7",
        beside && "grid grid-cols-[minmax(0,44rem)_minmax(18rem,1fr)] gap-x-8",
      )}
    >
      {end && <EndsHere after={end} part={part} />}
      <div
        className={cn(
          "relative min-w-0 self-start transition-colors",
          lead && asks && "-mx-3 rounded-md px-3 py-1.5",
          active && atThumb && "bg-accent-soft/60",
          flagged && "bg-bad-soft",
        )}
      >
        {number !== undefined && (
          <span
            className={cn(
              "num absolute -left-6 w-5 text-right text-caption text-ink-3 max-md:hidden",
              asks ? "top-2.5" : "top-7.5",
            )}
          >
            {number}
          </span>
        )}
        <div className={cn(end && "text-ink-2")}>{children}</div>
        {atThumb && lead && answered !== undefined && (
          <p className="mt-1 flex justify-end font-[600] text-caption">
            <span className={cn(flagged ? "text-bad" : "text-accent-ink")}>
              {choicesOf(lead).find((c) => c.value === answered)?.name}
            </span>
          </p>
        )}
      </div>
      {asks && !(end && lead) && (
        <div className={cn(!beside && "-mx-2.5 mt-2")}>
          <Asks
            part={part}
            lead={lead}
            only={atThumb ? (a) => a.question !== lead : undefined}
            className={cn(beside && "sticky top-14 max-h-[calc(100dvh-6rem)] overflow-y-auto")}
          />
        </div>
      )}
    </section>
  );
}

/** Says once why nothing is asked from here on. */
function EndsHere({ after, part }: { after: string; part: Part }) {
  const { flow } = useChat();
  const last = flow.parts.find((p) => p.id === after)!;
  if (flow.parts[flow.parts.indexOf(part) - 1] !== last) return null;
  return (
    <div className="col-span-full mt-3 mb-5 flex items-center gap-3 text-caption text-ink-2">
      <span className="h-px flex-1 bg-line-2" />
      {last.name} ends it. What follows needs no answer.
      <span className="h-px flex-1 bg-line-2" />
    </div>
  );
}

const NAME = "font-[560] text-caption text-ink-3";
const LONG = 280; // characters that fill the lines of a bubble

/** A step with the name of who speaks. What people wrote stands at the right, in a bubble. */
export function StepRow({
  step,
  plain,
  goesOn,
}: {
  step: Step;
  plain?: boolean;
  /** The same one spoke before, so the name is known. */
  goesOn?: boolean;
}) {
  const target = `messages/${step.index}`;
  const { message } = step;
  if (plain) return <StepBody step={step} target={target} />;
  const name = (
    <p className={cn("mb-1", goesOn ? "sr-only" : NAME)}>
      <Speaker message={message} />
    </p>
  );
  if (message.role === "user") {
    return (
      <div
        className={cn(
          "ml-auto max-w-[88%]",
          wordsOf(message).length < LONG && Array.isArray(message.content) === false
            ? "w-fit"
            : "w-full",
        )}
      >
        <div className="flex justify-end">{name}</div>
        <div className="rounded-lg rounded-tr-xs bg-ground px-4 py-2.5">
          <StepBody step={step} target={target} />
        </div>
      </div>
    );
  }
  return (
    <>
      {name}
      <StepBody step={step} target={target} />
    </>
  );
}
