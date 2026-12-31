/** A long trajectory: all steps at the left, one of them to read, its questions in the panel. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronUp, List, MessageSquare, Settings2, User, Wrench } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { compact, plural } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { Button, IconButton, Sheet, StateGlyph, Swatch } from "@/ui";
import type { Answers } from "../required";
import { StepBody } from "./Body";
import { StepRow } from "./Conversation";
import { asJson, type Part, type Step, stepsOf, type ToolCall, wordsOf } from "./content";
import { useAnswers, useChat, useFocus } from "./context";
import { type Flag, flagOf, isOpen, noteOf } from "./flow";
import { disputed, inWords, useOthers } from "./others";
import { ResponseBody } from "./Responses";
import { Speaker } from "./Speaker";

const ROW = 32;
const TALL = 44;

export function Trace({ width }: { width: number }) {
  const { content, order, flow } = useChat();
  const steps = useMemo(() => stepsOf(content.messages), [content]);
  // A response is what comes after the last message.
  const ids = useMemo(
    () => [...steps.map((s) => `messages/${s.index}`), ...order.map((r) => `responses/${r.id}`)],
    [steps, order],
  );
  const at = useFocus((f) => ids.indexOf(f.part));
  const move = useFocus((f) => f.move);
  const view = useRef<HTMLDivElement>(null);
  const step = steps[at];
  const response = order[at - steps.length];
  const goal = steps.find((s) => s.message.role === "user");
  const conclusion = useFocus((f) => f.part === "item");

  // biome-ignore lint/correctness/useExhaustiveDependencies: another step is read from its start
  useEffect(() => {
    view.current?.scrollTo({ top: 0 });
  }, [at]);

  const beside = width >= 680;
  const [listed, setListed] = useState(false);
  const list = (width: number | string) => (
    <StepList steps={steps} ids={ids} at={at} move={move} width={width} />
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: whoever chose a step wants to read it
  useEffect(() => setListed(false), [move]);

  return (
    <div className="flex h-full">
      {beside ? (
        list(width < 900 ? 240 : 320)
      ) : (
        <Sheet open={listed} onOpenChange={setListed} title={plural(ids.length, "step")}>
          <div className="h-full">{list("100%")}</div>
        </Sheet>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-10 shrink-0 items-center gap-2 border-b bg-surface pr-2 pl-5 pointer-coarse:h-13">
          <h2 className="min-w-0 flex-1 truncate font-medium">
            {step ? <Speaker message={step.message} /> : response ? "Response" : "The whole trace"}
          </h2>
          {at >= 0 && beside && (
            <span className="num text-caption text-ink-3">
              Step {at + 1} of {ids.length}
            </span>
          )}
          {!beside && (
            <Button size="sm" icon={List} onClick={() => setListed(true)}>
              {at >= 0 ? `Step ${at + 1} of ${ids.length}` : "All steps"}
            </Button>
          )}
          {beside && (
            <>
              <IconButton
                icon={ChevronUp}
                label="Previous step"
                keys="k"
                size="xs"
                disabled={at === 0}
                onClick={() => flow.step(-1)}
              />
              <IconButton
                icon={ChevronDown}
                label="Next step"
                keys="j"
                size="xs"
                disabled={conclusion}
                onClick={() => flow.step(1)}
              />
            </>
          )}
        </header>
        <div ref={view} className="min-h-0 flex-1 overflow-y-auto" data-scroll>
          <div className="mx-auto max-w-[calc(88ch+2.5rem)] space-y-6 px-5 py-5">
            {step ? (
              <StepBody key={step.index} step={step} target={`messages/${step.index}`} alone />
            ) : response ? (
              <ResponseBody response={response} />
            ) : (
              <>
                <Found />
                {goal && <StepRow step={goal} />}
                {steps.length > 1 && <StepRow step={steps.at(-1)!} />}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The steps where somebody found something, to look over before the run is judged as a whole. */
function Found() {
  const { flow } = useChat();
  const keys = useAnswers((a) =>
    flow.parts
      .filter((p) => p.id !== "item" && (flagOf(p, a) || noteOf(p, a)))
      .map((p) => p.id)
      .join("\n"),
  );
  if (!keys) return null;
  return (
    <section>
      <h3 className="mb-2 font-[620] text-heading">What you found</h3>
      <ul className="divide-y divide-line">
        {keys.split("\n").map((id) => (
          <FoundRow key={id} part={flow.parts.find((p) => p.id === id)!} />
        ))}
      </ul>
    </section>
  );
}

function FoundRow({ part }: { part: Part }) {
  const { flow, content } = useChat();
  const words = useAnswers((a) => said(part, a).join(" · "));
  const message = content.messages[Number(part.id.split("/")[1])];
  return (
    <li>
      <button
        type="button"
        onClick={() => flow.goTo(part.id)}
        className="flex w-full items-baseline gap-3 rounded-sm px-1 py-2 text-left hover:bg-hover pointer-coarse:min-h-11"
      >
        <span className="num shrink-0 text-ink-3">{part.name}</span>
        <span className="min-w-0 flex-1 text-pretty font-[560]">{words}</span>
        {message && (
          <Speaker
            message={message}
            className="max-w-[40%] text-caption text-ink-3 max-md:hidden"
          />
        )}
      </button>
    </li>
  );
}

/** What was answered about a part that makes it worth another look. */
function said(part: Part, answers: Answers): string[] {
  const words = (found: Flag | null) =>
    found ? [inWords(found.asked.question, found.value, String, null).replace(/^-/, "−")] : [];
  const flag = words(flagOf(part, answers));
  const notes = part.questions
    .filter((a) => a.question.type === "multiselect")
    .flatMap((a) => words(noteOf({ ...part, questions: [a] }, answers)));
  return [...flag, ...notes];
}

/** What a step does, in a few words and without the signs of Markdown. */
function gist({ message }: Step): string {
  const [first, ...more] = message.tool_calls ?? [];
  if (first) return more.length ? `and ${more.length} more` : firstValue(first);
  let text = wordsOf(message).trimStart().slice(0, 400);
  if (message.name && text.startsWith(message.name)) text = text.slice(message.name.length);
  const line = text.split("\n").find((l) => /[\p{L}\p{N}]/u.test(l)) ?? text;
  return line.replace(/^[\s:#>*_-]+|[*_`]{2,}/g, "").slice(0, 120) || "Empty";
}

/** What tells one call from the next: its first argument that is a word or a number. */
function firstValue(call: ToolCall): string {
  const value = Object.values(asJson(call.function?.arguments) ?? {}).find(
    (v) => typeof v === "string" || typeof v === "number",
  );
  return value === undefined ? "" : String(value).split("\n", 1)[0]!.slice(0, 80);
}

const sizeOf = ({ message, results }: Step): number =>
  wordsOf(message).length +
  JSON.stringify(message.tool_calls ?? "").length +
  results.reduce((sum, r) => sum + wordsOf(r.message).length, 0);

function StepList({
  steps,
  ids,
  at,
  move,
  width,
}: {
  steps: Step[];
  ids: string[];
  at: number;
  move: number;
  width: number | string;
}) {
  const { flow, names } = useChat();
  // Where several speak, who it is has a line of its own.
  const named = names.length > 1;
  const scroller = useRef<HTMLDivElement>(null);
  const touch = useMedia("(pointer: coarse)");
  const whole = flow.parts.find((p) => p.id === "item");
  const virtual = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => (named || touch ? TALL : ROW),
    overscan: 12,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a move brings a row into view
  useEffect(() => {
    if (at >= 0) virtual.scrollToIndex(at, { align: "auto" });
  }, [at, move]);
  return (
    <nav
      aria-label="Steps"
      className={cn(
        "@container flex shrink-0 flex-col text-small",
        width === "100%" ? "h-full" : "border-r bg-surface",
      )}
      style={{ width }}
    >
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        <div className="relative" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map(({ index, start }) => (
            <div
              key={index}
              className={cn("absolute inset-x-0 top-0", named || touch ? "h-11" : "h-8")}
              style={{ transform: `translateY(${start}px)` }}
            >
              <StepLink
                id={ids[index]!}
                step={steps[index]}
                number={index + 1}
                sized={width === 320}
                named={named}
                active={index === at}
              />
            </div>
          ))}
        </div>
      </div>
      {whole && (
        <div className="border-t p-1.5">
          <PartLink id="item" active={at < 0} className="h-9 pointer-coarse:h-11">
            <span className="min-w-0 flex-1 truncate font-medium">Conclusion</span>
          </PartLink>
        </div>
      )}
    </nav>
  );
}

function StepLink({
  id,
  step,
  number,
  sized,
  named,
  active,
}: {
  id: string;
  step?: Step;
  number: number;
  sized: boolean;
  named: boolean;
  active: boolean;
}) {
  const { flow } = useChat();
  const { role, tool_calls } = step?.message ?? { role: "assistant" };
  const words = useAnswers((a) =>
    named ? said(flow.parts.find((p) => p.id === id)!, a).join(", ") : "",
  );
  const isTool = !!tool_calls?.length || role === "tool";
  const Icon =
    role === "user" ? User : isTool ? Wrench : role === "assistant" ? MessageSquare : Settings2;
  return (
    <PartLink id={id} active={active} named={named} size={sized && step ? sizeOf(step) : undefined}>
      <span className="num w-6 shrink-0 text-right text-caption text-ink-3">{number}</span>
      {!(named && step) && <Icon className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
      <span className="min-w-0 flex-1 truncate leading-[1.35]">
        {named && step && (
          <Speaker message={step.message} className="flex font-[560] text-caption" />
        )}
        {tool_calls?.[0] && (
          <span className="mr-1.5 font-[560]">
            {tool_calls[0].function?.name ?? "Unknown tool"}
          </span>
        )}
        <span className={cn((tool_calls?.length || named) && "text-caption text-ink-3")}>
          {words ? (
            <span className="font-[560] text-ink">{words}</span>
          ) : step ? (
            gist(step)
          ) : (
            "Response"
          )}
        </span>
      </span>
    </PartLink>
  );
}

function PartLink({
  id,
  active,
  named,
  size,
  className,
  children,
}: {
  id: string;
  active: boolean;
  /** What was found has the place of the first words. */
  named?: boolean;
  size?: number;
  className?: string;
  children: React.ReactNode;
}) {
  const { flow } = useChat();
  const part = flow.parts.find((p) => p.id === id)!;
  const flag = useAnswers((a) => flagOf(part, a)?.asked);
  const value = useAnswers((a) => flagOf(part, a)?.value);
  const words = useAnswers((a) => said(part, a).join(", "));
  const end = useAnswers(() => flow.endBefore(part)?.id);
  const open = useAnswers((a) => flow.asks(part).some((x) => isOpen(x, a) && x.question.required));
  const answered = useAnswers((a) => part.questions.some((x) => a.has(x.key)));
  const others = useOthers();
  const differ = useMemo(() => disputed(others, part.questions).size > 0, [others, part]);
  const option = flag?.question.options?.find((o) => o.id === value);
  return (
    <button
      type="button"
      aria-current={active || undefined}
      data-step={id}
      data-flag={option?.id ?? (flag ? String(value) : undefined)}
      onClick={() => flow.goTo(id)}
      className={cn(
        "flex h-full w-full min-w-0 items-center gap-2 rounded-sm pr-2 pl-1 text-left hover:bg-hover",
        flag && id !== "item" && "bg-bad-soft hover:bg-bad-soft",
        end && "text-ink-3",
        active && "bg-accent-soft hover:bg-accent-soft",
        className,
      )}
    >
      {children}
      {differ && (
        <span
          className="shrink-0 font-[580] text-caption text-need-ink"
          title="People do not agree"
        >
          differs
        </span>
      )}
      {words && !named && id !== "item" ? (
        <span
          className={cn(
            "flex min-w-0 max-w-[45%] shrink-0 items-center gap-1.5 text-caption",
            flag ? "text-bad" : "text-ink",
          )}
          title={words}
        >
          {option?.color && <Swatch color={option.color} />}
          <span className="hidden truncate font-[560] @min-[15rem]:inline">{words}</span>
        </span>
      ) : (
        size !== undefined &&
        !words && <span className="num shrink-0 text-caption text-ink-3">{compact(size)}</span>
      )}
      {end ? (
        <span className="shrink-0 text-caption">not needed</span>
      ) : open || answered ? (
        <StateGlyph state={open ? "todo" : "done"} />
      ) : (
        <span className="w-3 shrink-0" />
      )}
    </button>
  );
}
