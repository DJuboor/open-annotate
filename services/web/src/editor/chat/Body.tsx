/** What messages say: text as Markdown or as it is, tool calls with their results, pictures. */
import { ChevronRight, Wrench } from "lucide-react";
import {
  memo,
  type ReactNode,
  startTransition,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { create } from "zustand";
import { cn } from "@/lib/cn";
import { bytes, count } from "@/lib/format";
import { Markdown, TextButton } from "@/ui";
import { useEditor } from "../context";
import { useTextSize } from "../text/marking";
import { Passage } from "../text/passage";
import { SpanText } from "../text/SpanText";
import {
  asJson,
  type Message,
  type Piece,
  plainText,
  resultOf,
  type Step,
  type ToolCall,
  videoIn,
  wordsOf,
} from "./content";
import { useChat } from "./context";
import type { Range } from "./diff";
import { formatted as formattedText, linesOf, pieces } from "./markdown";

/** Text to read. target is where words can be marked, when the label schema has classes. */
export const Reading = memo(function Reading({ text, target }: { text: string; target?: string }) {
  const { formatted, marking } = useChat();
  const size = useTextSize((s) => s.size);
  if (!text) return <p className="text-ink-3">Empty</p>;
  if (marking && target) return <ToMark text={text} target={target} formatted={formatted} />;
  return (
    <div translate="no" style={{ fontSize: size, lineHeight: 1.65 }}>
      <InPieces
        text={text}
        cut={formatted ? pieces : linesOf}
        draw={formatted ? drawMarkdown : drawPlain}
      />
    </div>
  );
});

/** Text in which words get labels. */
function ToMark({
  text,
  target,
  formatted,
  className,
}: {
  text: string;
  target: string;
  formatted: boolean;
  className?: string;
}) {
  const passage = useMemo(
    () => (formatted ? formattedText(text) : new Passage(text)),
    [text, formatted],
  );
  return <SpanText passage={passage} target={target} className={className} />;
}

const drawMarkdown = (text: string) => <Markdown>{text}</Markdown>;
const drawPlain = (text: string) => (
  <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>
);

/** Draws the first screens of a long text at once, and the rest without keeping anybody waiting. */
function InPieces({
  text,
  cut,
  draw,
}: {
  text: string;
  cut: (text: string) => string[];
  draw: (text: string) => ReactNode;
}) {
  const parts = useMemo(() => cut(text), [cut, text]);
  const [drawn, setDrawn] = useState(2);
  useEffect(() => {
    if (drawn < parts.length) startTransition(() => setDrawn(drawn + 2));
  }, [drawn, parts]);
  if (parts.length === 1) return draw(text);
  return (
    <div>
      {parts.map((part, i) => (
        <div
          key={i}
          className="mb-3 [content-visibility:auto]"
          style={{ containIntrinsicBlockSize: `auto ${Math.round((part.length / 70) * 26)}px` }}
        >
          {i < drawn && <Part text={part} draw={draw} />}
        </div>
      ))}
    </div>
  );
}
const Part = memo(({ text, draw }: { text: string; draw: (text: string) => ReactNode }) =>
  draw(text),
);

/** Text as it is, with the words marked that the other response does not have. */
export function Different({ text, ranges }: { text: string; ranges: Range[] }) {
  const size = useTextSize((s) => s.size);
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    parts.push(
      text.slice(at, start),
      <mark
        key={start}
        className="rounded-xs bg-pressed text-ink underline decoration-2 decoration-ink-3 underline-offset-4"
      >
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  return (
    <div
      translate="no"
      className="whitespace-pre-wrap [overflow-wrap:anywhere]"
      style={{ fontSize: size, lineHeight: 1.65 }}
    >
      {parts}
      {text.slice(at)}
    </div>
  );
}

const PROMPT = 132; // pixels: five lines

/** One message with its tool calls, and what the tools answered. */
export function StepBody({ step, target }: { step: Step; target?: string }) {
  const { message, results } = step;
  const calls = message.tool_calls ?? [];
  const used = new Set<number>();
  return (
    <div translate="no" className="space-y-3">
      {message.role === "system" || message.role === "developer" ? (
        // It is the same for many tasks, so its first lines are enough to know it.
        <Clamp
          tall={PROMPT}
          target={target}
          more={`Show all ${count(wordsOf(message).length)} characters`}
        >
          <Content content={message.content} target={target} />
        </Clamp>
      ) : message.role === "tool" ? (
        <Result text={wordsOf(message)} content={message.content} target={target} />
      ) : (
        (message.content?.length || !calls.length) && (
          <Content content={message.content} target={target} />
        )
      )}
      {calls.map((call, i) => {
        const result = resultOf(step, i);
        if (result) used.add(result.index);
        return (
          <Call key={i} call={call}>
            {result && <ResultOf result={result} target={target} />}
          </Call>
        );
      })}
      {results
        .filter((r) => !used.has(r.index))
        .map((r) => (
          <ResultOf key={r.index} result={r} target={target} />
        ))}
    </div>
  );
}

/** A result is a message of its own, so words in it are marked there and not in the call. */
function ResultOf({ result, target }: { result: Step["results"][number]; target?: string }) {
  const { index, message } = result;
  return (
    <Result
      text={wordsOf(message)}
      content={message.content}
      target={target && `messages/${index}`}
    />
  );
}

export function Content({ content, target }: { content: Message["content"]; target?: string }) {
  const text = plainText(content);
  if (text !== null) return <Reading text={text} target={target} />;
  return (
    <div className="space-y-3">
      {(content as Piece[]).map((piece, i) => (
        <PieceView key={i} piece={piece} />
      ))}
    </div>
  );
}

function PieceView({ piece }: { piece: Piece }) {
  if (typeof piece.text === "string") return <Reading text={piece.text} />;
  const image = (piece.image_url as { url?: string } | undefined)?.url ?? piece.image_url;
  if (typeof image === "string") {
    return (
      <a href={image} target="_blank" rel="noreferrer noopener" className="inline-block">
        <img
          src={image}
          alt="Attached to this message"
          className="max-h-[28rem] max-w-full rounded-md"
        />
      </a>
    );
  }
  const video = videoIn(piece);
  if (video) {
    return (
      // biome-ignore lint/a11y/useMediaCaption: these are clips to judge, and nobody has written captions
      <video
        src={video}
        controls
        loop
        playsInline
        className="max-h-[28rem] max-w-full rounded-md"
      />
    );
  }
  return <Json value={piece} />;
}

/** A tool call: which tool, what it was given, and what came back. What is long is cut. */
function Call({ call, children }: { call: ToolCall; children: ReactNode }) {
  const { formatted } = useChat();
  const given = call.function?.arguments;
  const value = asJson(given);
  const [only, ...more] = Object.values(value ?? {});
  return (
    <div className="rounded-md bg-sunken px-4 py-3">
      <p className="flex items-center gap-2">
        <Wrench className="size-3.5 shrink-0 text-ink-3" aria-hidden />
        <span className="min-w-0 truncate font-[600]">{call.function?.name ?? "Unknown tool"}</span>
      </p>
      <div className="mt-1.5">
        {formatted && typeof only === "string" && !more.length ? (
          // One value says it all: a command, a question, an address.
          <LongText text={only} />
        ) : value && formatted ? (
          <Clamp>
            <Json value={value} />
          </Clamp>
        ) : given ? (
          <LongText text={typeof given === "string" ? given : JSON.stringify(given, null, 2)} />
        ) : (
          <p className="text-ink-3">No arguments</p>
        )}
      </div>
      {children && <div className="mt-3 border-t pt-2.5">{children}</div>}
    </div>
  );
}

/** What a tool answered, with its size. */
function Result({
  text,
  content,
  target,
}: {
  text: string;
  content?: Message["content"];
  /** Where words of it can be marked. */
  target?: string;
}) {
  const { formatted, marking } = useChat();
  const json = useMemo(() => (formatted ? asJson(text) : null), [formatted, text]);
  return (
    <div className="space-y-1">
      <p className="flex justify-between gap-3 text-caption text-ink-3">
        <span>Result</span>
        <span className="num">{text && bytes(new Blob([text]).size)}</span>
      </p>
      {content && plainText(content) === null ? (
        <Content content={content} />
      ) : json ? (
        <Clamp>
          <Json value={json} />
        </Clamp>
      ) : text && target && marking ? (
        <Clamp target={target}>
          <ToMark
            text={text}
            target={target}
            formatted={false}
            className="font-mono [&_button]:font-sans"
          />
        </Clamp>
      ) : text ? (
        <LongText text={text} />
      ) : (
        <p className="text-ink-3">Nothing came back</p>
      )}
    </div>
  );
}

const WHOLE = "oa-chat-whole";
/** Whether long results show in full from the start, as somebody chose last. */
export const useWhole = create<{ on: boolean }>(() => ({
  on: localStorage.getItem(WHOLE) === "1",
}));
export function setWhole(on: boolean): void {
  localStorage.setItem(WHOLE, on ? "1" : "0");
  useWhole.setState({ on });
}

/** Cut unless somebody wants all of it: here, or everywhere. */
function useOpen(): [open: boolean, setOpen: (open: boolean) => void] {
  const everywhere = useWhole((s) => s.on);
  const [here, setHere] = useState<boolean | null>(null);
  return [here ?? everywhere, setHere];
}

const TALL = 480; // pixels: about half a screen

/** The beginning of something tall. What fits on half a screen shows at once. */
function Clamp({
  target,
  tall: most = TALL,
  more = "Show all",
  children,
}: {
  target?: string;
  tall?: number;
  /** What the button says that shows the rest. */
  more?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useOpen();
  // A label that somebody goes to may be in what is cut.
  const goal = useEditor((s) =>
    [...s.selected].some((id) => {
      const label = s.labels.get(id);
      return !!target && label?.kind === "span" && label.data.target === target;
    }),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody goes to a label
  useEffect(() => {
    if (goal) setOpen(true);
  }, [goal]);
  const [tall, setTall] = useState(false);
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const watch = new ResizeObserver(() => setTall(inner.current!.offsetHeight > most * 1.3));
    if (inner.current) watch.observe(inner.current);
    return () => watch.disconnect();
  }, [most]);
  const cut = tall && !open;
  return (
    <div>
      <div
        className={cn(cut && "overflow-clip mask-b-from-60%")}
        style={cut ? { maxHeight: most } : undefined}
      >
        <div ref={inner}>{children}</div>
      </div>
      {tall && (
        <TextButton
          className="mt-1 text-caption pointer-coarse:py-2.5"
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : more}
        </TextButton>
      )}
    </div>
  );
}

const LINES = 20;
const CHARACTERS = 2400;

/** Output of programs. What is longer than half a screen is cut until somebody wants all of it. */
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useOpen();
  const { cut, lines } = useMemo(() => {
    let cut = 0;
    let lines = 1;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
      if (lines++ === LINES) cut = at;
    }
    if (!cut || lines <= LINES + 5) cut = text.length;
    if (cut > CHARACTERS * 1.25) cut = CHARACTERS;
    return { cut, lines };
  }, [text]);
  const all = open || cut === text.length;
  return (
    <div className="font-mono text-caption leading-relaxed">
      <InPieces text={all ? text : text.slice(0, cut)} cut={linesOf} draw={drawPlain} />
      {cut < text.length && (
        <TextButton
          className="mt-1 font-sans text-caption pointer-coarse:py-2.5"
          onClick={() => setOpen(!open)}
        >
          {open
            ? "Show less"
            : lines > 1
              ? `Show all ${count(lines)} lines`
              : `Show all ${count(text.length)} characters`}
        </TextButton>
      )}
    </div>
  );
}

const MANY = 100;
const LARGE = 20_000; // characters

/** A value as an indented tree. What is large and deep starts folded. */
function Json({ value, depth = 0 }: { value: unknown; depth?: number }) {
  const [all, setAll] = useState(false);
  if (value === null || typeof value !== "object") return <Leaf value={value} />;
  const entries = Object.entries(value);
  if (!entries.length) return <Leaf value={Array.isArray(value) ? "[]" : "{}"} plain />;
  const shown = all ? entries : entries.slice(0, MANY);
  return (
    <div className={cn("text-small leading-relaxed", depth && "border-l pl-3")}>
      {shown.map(([name, child]) => (
        <Entry key={name} name={name} value={child} depth={depth} inList={Array.isArray(value)} />
      ))}
      {entries.length > shown.length && (
        <TextButton className="text-caption" onClick={() => setAll(true)}>
          Show {count(entries.length - shown.length)} more
        </TextButton>
      )}
    </div>
  );
}

function Entry({
  name,
  value,
  depth,
  inList,
}: {
  name: string;
  value: unknown;
  depth: number;
  inList: boolean;
}) {
  const nested = value !== null && typeof value === "object" && Object.keys(value).length > 0;
  const long = typeof value === "string" && value.includes("\n");
  const [open, setOpen] = useState(
    () => !nested || (depth < 6 && JSON.stringify(value).length < LARGE),
  );
  const label = (
    <span className={cn("text-ink-3", inList ? "num" : "font-mono text-caption")}>{name}</span>
  );
  if (!nested && !long) {
    return (
      <p className="flex gap-2">
        <span className="shrink-0">{label}</span>
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <Leaf value={value} />
        </span>
      </p>
    );
  }
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 rounded-xs pointer-coarse:min-h-9"
      >
        {label}
        <ChevronRight
          aria-hidden
          className={cn("size-3 text-ink-3 transition-transform", open && "rotate-90")}
        />
        {!open && (
          <span className="text-caption text-ink-3">
            {nested ? count(Object.keys(value).length) : count((value as string).length)}{" "}
            {nested ? "entries" : "characters"}
          </span>
        )}
      </button>
      {open &&
        (nested ? (
          <Json value={value} depth={depth + 1} />
        ) : (
          <div className="border-l pl-3">
            <LongText text={value as string} />
          </div>
        ))}
    </div>
  );
}

function Leaf({ value, plain }: { value: unknown; plain?: boolean }) {
  if (typeof value === "string") {
    if (value === "") return <span className="text-ink-3">empty text</span>;
    return plain ? <span className="font-mono text-caption text-ink-3">{value}</span> : value;
  }
  return <span className="num font-mono text-caption">{String(value)}</span>;
}
