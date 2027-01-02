/** All steps of a long run at the left: what each does, what was found in it, and the way there. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { MessageSquare, Settings2, User, Wrench } from "lucide-react";
import { type ComponentProps, useEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { compact } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { StateGlyph, Swatch } from "@/ui";
import { asJson, type Step, sizeOf, stepsOf, type ToolCall, wordsOf } from "./content";
import { useAnswers, useChat, useFocus } from "./context";
import { flagOf, isOpen } from "./flow";
import { disputed, found, useOthers } from "./others";
import { Speaker } from "./Speaker";

const ROW = 32;
const TALL = 44;

export function StepList({ className, style }: Pick<ComponentProps<"nav">, "className" | "style">) {
  const { content, names } = useChat();
  const steps = useMemo(() => stepsOf(content.messages), [content]);
  const at = useFocus((f) => steps.findIndex((s) => `messages/${s.index}` === f.message));
  // Where several speak, who it is has a line of its own.
  const named = names.length > 1;
  const scroller = useRef<HTMLDivElement>(null);
  const isTall = useMedia("(pointer: coarse)") || named;
  const virtual = useVirtualizer({
    count: steps.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => (isTall ? TALL : ROW),
    overscan: 12,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: only another step brings its row into view
  useEffect(() => {
    if (at >= 0) virtual.scrollToIndex(at, { align: "auto" });
  }, [at]);
  return (
    <nav
      aria-label="Steps"
      className={cn("@container flex flex-col text-small", className)}
      style={style}
    >
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto p-1.5">
        <div className="relative" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map(({ index, start }) => (
            <div
              key={index}
              className={cn("absolute inset-x-0 top-0", isTall ? "h-11" : "h-8")}
              style={{ transform: `translateY(${start}px)` }}
            >
              <StepLink
                step={steps[index]!}
                number={index + 1}
                named={named}
                active={index === at}
              />
            </div>
          ))}
        </div>
      </div>
    </nav>
  );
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

function StepLink({
  step,
  number,
  named,
  active,
}: {
  step: Step;
  number: number;
  named: boolean;
  active: boolean;
}) {
  const { flow } = useChat();
  const id = `messages/${step.index}`;
  const part = flow.parts.find((p) => p.id === id)!;
  const { role, tool_calls } = step.message;
  const flag = useAnswers((a) => flagOf(part, a)?.asked);
  const value = useAnswers((a) => flagOf(part, a)?.value);
  const words = useAnswers((a) => found(part, a).join(", "));
  const end = useAnswers(() => flow.endBefore(part)?.id);
  const open = useAnswers((a) => flow.asks(part).some((x) => isOpen(x, a) && x.question.required));
  const answered = useAnswers((a) => part.questions.some((x) => a.has(x.key)));
  const others = useOthers();
  const differ = useMemo(() => disputed(others, part.questions).size > 0, [others, part]);
  const option = flag?.question.options?.find((o) => o.id === value);
  const isTool = !!tool_calls?.length || role === "tool";
  const Icon =
    role === "user" ? User : isTool ? Wrench : role === "assistant" ? MessageSquare : Settings2;
  return (
    <button
      type="button"
      aria-current={active || undefined}
      data-step={id}
      data-flag={option?.id ?? (flag ? String(value) : undefined)}
      onClick={() => flow.goTo(id)}
      className={cn(
        "flex h-full w-full min-w-0 items-center gap-2 rounded-sm pr-2 pl-1 text-left hover:bg-hover",
        flag && "bg-bad-soft hover:bg-bad-soft",
        end && "text-ink-3",
        active && "bg-pressed hover:bg-pressed",
      )}
    >
      <span className="num w-6 shrink-0 text-right text-caption text-ink-3">{number}</span>
      {!named && <Icon className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
      <span className="min-w-0 flex-1 truncate leading-[1.35]">
        {named && <Speaker message={step.message} className="flex font-[560] text-caption" />}
        {tool_calls?.[0] && (
          <span className="mr-1.5 font-[560]">
            {tool_calls[0].function?.name ?? "Unknown tool"}
          </span>
        )}
        <span className={cn((tool_calls?.length || named) && "text-caption text-ink-3")}>
          {named && words ? <span className="font-[560] text-ink">{words}</span> : gist(step)}
        </span>
      </span>
      {differ && (
        <span
          className="shrink-0 font-[580] text-caption text-need-ink"
          title="People do not agree"
        >
          differs
        </span>
      )}
      {words && !named ? (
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
        !words && (
          <span className="num hidden shrink-0 text-caption text-ink-3 @min-[19rem]:inline">
            {compact(sizeOf(step))}
          </span>
        )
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
