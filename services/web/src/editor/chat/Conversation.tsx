/**
 * What was said, on one page from top to bottom: a conversation, or everything that an agent did.
 * What is asked about it stands on the sheet beside it, and what was answered stands here.
 */
import { startTransition, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { StateGlyph } from "@/ui";
import { StepBody } from "./Body";
import {
  openTopicOf,
  type Part,
  type Response,
  type Step,
  sizeOf,
  speakerOf,
  stepsOf,
  wordsOf,
} from "./content";
import { useAnswers, useChat, useFocus, useReveal } from "./context";
import { flagOf, isOpen } from "./flow";
import { Opening } from "./Opening";
import { found } from "./others";
import { useLook, useOpensAt } from "./page";
import { ReferenceBeside, ShortReference } from "./Sources";
import { Speaker } from "./Speaker";

export function Conversation({
  reference,
}: {
  /** Where the reference stands: in the text, beside it, or elsewhere. */
  reference: "inline" | "beside" | null;
}) {
  const { content, order, flow } = useChat();
  const page = useRef<HTMLDivElement>(null);
  const topic = openTopicOf(content);
  // Whoever comes back to a long one goes on where they were.
  const [place] = useState(() => {
    const { part } = flow.store.getState();
    const isLater = flow.parts.find((p) => p.questions.length)?.id !== part;
    return isLater && part !== "item" ? `[data-part="${CSS.escape(part)}"]` : null;
  });
  useOpensAt(page, place);
  useLook(page, "message");
  return (
    <div ref={page} className="h-full overflow-y-auto" data-scroll>
      <div
        className={cn(
          "mx-auto max-w-[50rem] px-3 pt-4 pb-24 md:px-6",
          reference === "beside" &&
            "grid max-w-[66rem] grid-cols-[minmax(0,1fr)_15rem] items-start gap-x-6",
        )}
      >
        <div className="min-w-0">
          {topic && <Opening title={topic}>Nothing was said yet.</Opening>}
          <Steps reference={reference === "inline"} />
          {order.map((response) => (
            <section
              key={response.id}
              data-part={`responses/${response.id}`}
              className="px-2 py-4 md:px-3"
            >
              <p className={cn(NAME, "mb-1")}>Response</p>
              <ResponseBody response={response} />
            </section>
          ))}
        </div>
        {reference === "beside" && <ReferenceBeside className="sticky top-4 py-3" />}
      </div>
    </div>
  );
}

const BATCH = 12; // messages that are drawn at once

/** Everything that was said. Messages with questions have a number, which the sheet names as well. */
export function Steps({ reference }: { reference: boolean }) {
  const { content, flow } = useChat();
  const steps = useMemo(() => stepsOf(content.messages), [content]);
  const numbered = flow.parts.some((p) => p.id.startsWith("messages/") && p.questions.length);
  const goal = steps.find((s) => s.message.role === "user") ?? steps[0];
  // The screens around the place where somebody starts come first, and keep nobody waiting.
  const [start] = useState(() =>
    steps.findIndex((s) => `messages/${s.index}` === flow.store.getState().message),
  );
  const [reach, setReach] = useState(BATCH);
  useEffect(() => {
    if (reach < steps.length) startTransition(() => setReach(reach + BATCH));
  }, [reach, steps]);
  return steps.map((step, i) => {
    const before = steps[i - 1];
    const row = {
      step,
      number: numbered ? i + 1 : undefined,
      goesOn: !!before && speakerOf(before.message) === speakerOf(step.message),
    };
    const isDrawn = Math.abs(i - Math.max(start, 0)) < reach;
    return (
      <Row key={step.index} {...row}>
        {isDrawn ? (
          <>
            <StepBody step={step} target={`messages/${step.index}`} />
            {step === goal && <ShortReference inline={reference} className="mt-4" />}
          </>
        ) : (
          <div style={{ height: Math.min(600, 24 + sizeOf(step) / 3) }} />
        )}
      </Row>
    );
  });
}

function Row({
  step,
  number,
  goesOn,
  children,
}: {
  step: Step;
  /** Which step it is, where something is asked about the steps. */
  number?: number;
  /** The same one spoke before, so the name is known. */
  goesOn: boolean;
  children: React.ReactNode;
}) {
  const { flow } = useChat();
  const id = `messages/${step.index}`;
  const part = flow.parts.find((p) => p.id === id)!;
  const asks = part.questions.length > 0;
  const isAt = useFocus((f) => asks && f.message === id);
  const isBad = useAnswers((a) => !!flagOf(part, a));
  const end = useAnswers(() => flow.endBefore(part)?.id);
  const ref = useReveal<HTMLElement>(useFocus((f) => f.part === id));
  const isPerson = step.message.role === "user";
  return (
    <>
      {end && <EndsHere after={end} part={part} />}
      <section
        ref={ref}
        data-part={id}
        data-asked={asks || undefined}
        aria-current={isAt || undefined}
        onClickCapture={() => asks && flow.touch(id)}
        className={cn(
          "relative scroll-mt-3 rounded-md px-2 py-3 transition-colors duration-200 md:px-3",
          number !== undefined && "md:pl-12",
          isAt && "bg-sunken",
          end && "text-ink-2",
        )}
      >
        <header
          className={cn(
            "flex min-h-5 items-center gap-2",
            goesOn && number !== undefined ? "md:-mb-5 md:justify-end" : goesOn ? "hidden" : "mb-1",
            isPerson && "md:justify-end",
          )}
        >
          {number !== undefined && (
            <span
              className={cn(
                "num grid h-5.5 min-w-7 place-items-center rounded-[7px] px-1 text-caption transition-colors md:absolute md:top-3 md:left-3",
                isAt
                  ? "bg-ink font-[640] text-canvas"
                  : isBad
                    ? "bg-bad-soft font-[580] text-bad"
                    : "text-ink-3",
              )}
            >
              {number}
            </span>
          )}
          <p className={cn(NAME, "min-w-0", goesOn && "md:sr-only")}>
            <Speaker message={step.message} />
          </p>
          {asks && <Outcome part={part} isNamed={!goesOn} />}
        </header>
        {isPerson ? <Bubble step={step}>{children}</Bubble> : children}
      </section>
    </>
  );
}

/** What was found in a part, or a check below its number once everything about it is answered. */
function Outcome({
  part,
  isNamed,
}: {
  part: Part;
  /** Who speaks has a line above the text, with room for words. */
  isNamed: boolean;
}) {
  const { flow } = useChat();
  const words = useAnswers((a) => found(part, a).join(", "));
  const isBad = useAnswers((a) => !!flagOf(part, a));
  const isDone = useAnswers(
    (a) =>
      part.questions.some((x) => a.has(x.key)) &&
      !flow.asks(part).some((x) => x.question.required && isOpen(x, a)),
  );
  if (!words)
    return isDone ? (
      <StateGlyph state="done" className="ml-auto md:absolute md:top-10 md:left-4.5" />
    ) : null;
  return (
    <span
      className={cn(
        "ml-auto max-w-[70%] truncate rounded-full px-2 font-[580] text-caption",
        isBad ? "bg-bad-soft text-bad" : "bg-pressed text-ink",
        !isNamed && "md:hidden",
      )}
      title={words}
    >
      {words}
    </span>
  );
}

/** Says once why nothing is asked from here on. */
function EndsHere({ after, part }: { after: string; part: Part }) {
  const { flow } = useChat();
  const last = flow.parts.find((p) => p.id === after)!;
  if (flow.parts[flow.parts.indexOf(part) - 1] !== last) return null;
  return (
    <div className="my-4 flex items-center gap-3 text-caption text-ink-2">
      <span className="h-px flex-1 bg-line-2" />
      {last.name} ends it. What follows needs no answer.
      <span className="h-px flex-1 bg-line-2" />
    </div>
  );
}

const NAME = "font-[560] text-caption text-ink-3";
const LONG = 280; // characters that fill the lines of a bubble

/** What people wrote stands at the right. */
function Bubble({ step, children }: { step: Step; children: React.ReactNode }) {
  const { message } = step;
  const isShort = wordsOf(message).length < LONG && !Array.isArray(message.content);
  return (
    <div
      className={cn(
        "ml-auto max-w-[88%] rounded-lg rounded-tr-xs bg-ground px-4 py-2.5",
        isShort ? "w-fit" : "w-full",
      )}
    >
      {children}
    </div>
  );
}

/** A step with the name of who speaks, where nothing is asked about it. */
export function StepRow({ step, target }: { step: Step; target?: string }) {
  const body = <StepBody step={step} target={target} />;
  const isPerson = step.message.role === "user";
  return (
    <div>
      <p className={cn(NAME, "mb-1 flex", isPerson && "justify-end")}>
        <Speaker message={step.message} />
      </p>
      {isPerson ? <Bubble step={step}>{body}</Bubble> : body}
    </div>
  );
}

export function ResponseBody({ response }: { response: Response }) {
  const steps = useMemo(
    () => stepsOf(response.messages ?? [{ role: "assistant", content: response.content }]),
    [response],
  );
  if (!response.messages?.length)
    return <StepBody step={steps[0]!} target={`responses/${response.id}`} />;
  return (
    <div className="space-y-6">
      {steps.map((step) => (
        <StepRow key={step.index} step={step} />
      ))}
    </div>
  );
}
