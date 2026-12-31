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
import { cn } from "@/lib/cn";
import { bytes, count } from "@/lib/format";
import { Markdown, TextButton } from "@/ui";
import { useEditor } from "../context";
import { useTextSize } from "../text/marking";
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
import { linesOf, pieces } from "./markdown";

/** Text to read. target is where words can be marked, when the label schema has classes. */
export const Reading = memo(function Reading({
  text,
  target,
  className,
}: {
  text: string;
  target?: string;
  className?: string;
}) {
  const { formatted, marking } = useChat();
  const size = useTextSize((s) => s.size);
  if (!text) return <p className="text-ink-3">Empty</p>;
  if (!formatted && marking && target)
    return <SpanText text={text} target={target} className={className} />;
  return (
    <div translate="no" style={{ fontSize: size, lineHeight: 1.65 }} className={className}>
      <InPieces
        text={text}
        cut={formatted ? pieces : linesOf}
        draw={formatted ? drawMarkdown : drawPlain}
      />
    </div>
  );
});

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

/** One message with its tool calls, and what the tools answered. */
export function StepBody({
  step,
  target,
  alone,
}: {
  step: Step;
  target?: string;
  /** Nothing else is on the page, so what a tool answered need not be cut. */
  alone?: boolean;
}) {
  const { message, results } = step;
  const calls = message.tool_calls ?? [];
  const used = new Set<number>();
  return (
    <div translate="no" className="space-y-3">
      {message.role === "system" || message.role === "developer" ? (
        <Folded text={wordsOf(message)}>
          <Content content={message.content} target={target} />
        </Folded>
      ) : message.role === "tool" ? (
        <Result text={wordsOf(message)} content={message.content} target={target} whole={alone} />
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

/** The first line of something that is rarely read, to open when it is needed. */
function Folded({ text, children }: { text: string; children: ReactNode }) {
  const short = text.length < 160 && !text.includes("\n");
  const [open, setOpen] = useState(short);
  if (short) return children;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-xs text-left text-ink-2 hover:text-ink pointer-coarse:min-h-11"
      >
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 shrink-0 text-ink-3 transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate">
          {open ? "Fold" : text.trim().split("\n", 1)[0]}
        </span>
        <span className="num shrink-0 text-caption text-ink-3">
          {count(text.length)} characters
        </span>
      </button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  );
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
  whole = false,
}: {
  text: string;
  content?: Message["content"];
  /** Where words of it can be marked. */
  target?: string;
  /** Show all of it from the start. */
  whole?: boolean;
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
      ) : text && target && marking && !formatted ? (
        <Clamp target={target} whole={whole}>
          <Reading text={text} target={target} className="font-mono [&_button]:font-sans" />
        </Clamp>
      ) : json ? (
        <Clamp whole={whole}>
          <Json value={json} />
        </Clamp>
      ) : text ? (
        <LongText text={text} whole={whole} />
      ) : (
        <p className="text-ink-3">Nothing came back</p>
      )}
    </div>
  );
}

const TALL = 176; // pixels of a value that show before somebody asks for all of it

/** The beginning of something tall, to open when it is needed. */
function Clamp({
  target,
  whole = false,
  children,
}: {
  target?: string;
  whole?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(whole);
  // A label that somebody goes to may be in what is cut.
  const goal = useEditor((s) =>
    [...s.selected].some((id) => {
      const label = s.labels.get(id);
      return !!target && label?.kind === "span" && label.data.target === target;
    }),
  );
  useEffect(() => {
    if (goal) setOpen(true);
  }, [goal]);
  const [tall, setTall] = useState(false);
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const watch = new ResizeObserver(() => setTall(inner.current!.offsetHeight > TALL * 1.3));
    if (inner.current) watch.observe(inner.current);
    return () => watch.disconnect();
  }, []);
  const cut = tall && !open;
  return (
    <div>
      <div
        className={cn(cut && "overflow-clip mask-b-from-60%")}
        style={cut ? { maxHeight: TALL } : undefined}
      >
        <div ref={inner}>{children}</div>
      </div>
      {tall && (
        <TextButton
          className="mt-1 text-caption pointer-coarse:py-2.5"
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show all"}
        </TextButton>
      )}
    </div>
  );
}

const LINES = 7;
const CHARACTERS = 700;

/** Output of programs, cut after a few lines until somebody wants all of it. */
function LongText({ text, whole = false }: { text: string; whole?: boolean }) {
  const [open, setOpen] = useState(whole);
  const { cut, lines } = useMemo(() => {
    let cut = 0;
    let lines = 1;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
      if (lines++ === LINES) cut = at;
    }
    if (!cut || lines <= LINES + 3) cut = text.length;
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

const MANY = 20;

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
    () => !nested || (depth < 2 && JSON.stringify(value).length < 2000),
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
