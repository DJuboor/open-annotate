/** Texts and chats with what each wording finds in them, or one of them from beginning to end. */
import { CircleCheck } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { ROLES } from "../../../../editor/chat/content";
import { Passage } from "../../../../editor/text/passage";
import type { Alone } from "./Classes";
import type { Wanted } from "./draft";
import { excerpt, pieces, type Range } from "./excerpt";
import { Bar, type Drawn, drawn, said } from "./Pictures";
import type { Results, ToTry } from "./results";
import { boxOf, FOR_NAMES, targetOf } from "./spans";

interface Part {
  target: string | null;
  name: string | null;
  passage: Passage;
}
export type Text = ToTry & { item_key: string; parts: Part[] };

/** A text as the server sends it, with its names as boxes. */
export function textOf(text: Schemas["TextToTry"]): Text {
  let responses = 0;
  return {
    ...text,
    marked: text.marked.map((m) => ({
      class_id: m.class_id,
      box: boxOf(m.span),
      is_crowd: false,
    })),
    parts: text.parts.map((p) => ({
      target: p.target,
      name: p.target?.startsWith("responses/")
        ? `Response ${++responses}`
        : p.name && (ROLES[p.name] ?? p.name),
      passage: new Passage(p.text),
    })),
  };
}

const MOST_PARTS = 5; // of a chat, in the list

type Look = "open" | "right" | "wrong" | "missed";
interface Marked extends Range {
  color: string;
  name: string;
  look: Look;
  confidence: number | null;
}

/** What is marked in one part, in the units of the browser. */
function markedIn(part: Part, { marks, missed }: Drawn, isFinished: boolean): Marked[] {
  const found = marks.map((m) => ({
    ...m,
    look: m.isWrong ? ("wrong" as const) : isFinished ? ("right" as const) : ("open" as const),
  }));
  const not = missed.map((m) => ({ ...m, look: "missed" as const, confidence: null }));
  return [...found, ...not]
    .filter((m) => targetOf(m.box) === part.target)
    .map(({ box: [start, , length], color, name, look, confidence }) => ({
      ...part.passage.unitsOf({ start, end: start + length }),
      ...{ color, name, look, confidence },
    }));
}

const SAID: Record<Look, string> = {
  open: "",
  right: "",
  wrong: ", which nobody marked",
  missed: ", missed",
};

function Words({
  text,
  part,
  marks,
  isNamed,
}: {
  text: string;
  part: Range;
  marks: Marked[];
  /** Says behind each name what it was found as, and how sure the model is. */
  isNamed: boolean;
}) {
  return pieces(part, marks).map(({ start, end, marks: here }) => {
    const words = text.slice(start, end);
    if (!here.length) return words;
    // What was found as another class than it is, is both: a wrong find and a missed name.
    const found = here.filter((m) => m.look !== "missed");
    const inner = found.at(-1);
    const ending = isNamed ? here.filter((m) => m.end === end) : [];
    return (
      <span key={start}>
        <mark
          title={here
            .map(
              (m) =>
                `${m.name}${m.confidence === null ? "" : ` ${percent(m.confidence)}`}${SAID[m.look]}`,
            )
            .join("; ")}
          className={cn(
            "rounded-[3px] box-decoration-clone px-px text-inherit",
            inner?.look === "wrong" && "line-through decoration-2 decoration-ink/60",
            found.length < here.length && "outline-[1.5px] outline-ink-2 outline-dashed",
          )}
          style={{
            background: inner
              ? `color-mix(in srgb, ${inner.color} 20%, transparent)`
              : "transparent",
            boxShadow: found
              .toReversed()
              .map((m, depth) => `0 ${2 + depth * 3}px 0 ${m.color}`)
              .join(", "),
          }}
        >
          {words}
        </mark>
        {ending.map((m) => (
          <span
            key={`${m.name} ${m.look}`}
            className="num mx-1 whitespace-nowrap font-[560] text-ink-2 text-micro"
          >
            {m.look === "missed"
              ? `${m.name}, missed`
              : `${m.name} ${m.confidence === null ? "" : percent(m.confidence)}`}
          </span>
        ))}
      </span>
    );
  });
}

interface Props {
  texts: Text[];
  classes: Wanted[];
  results: Results;
  alone: Alone | null;
  at: number;
}

const numbers = (text: Text, what: Drawn): string => {
  const wrong = what.marks.filter((m) => m.isWrong).length;
  const judged = text.is_finished
    ? `, ${count(wrong)} wrong, ${count(what.missed.length)} missed`
    : "";
  return `${plural(what.marks.length, "find")}${judged}`;
};

export function Texts({
  texts,
  classes,
  results,
  alone,
  at,
  onOpen,
}: Props & { onOpen: (n: number) => void }) {
  return (
    <ul className="divide-y divide-line border-y">
      {texts.map((text, n) => {
        const what = drawn(text, classes, results, alone, FOR_NAMES);
        return (
          <Row key={text.task_id} isAt={n === at} label={said(text, what)} onOpen={() => onOpen(n)}>
            <span className="num mb-1 flex items-center gap-1.5 text-ink-3 text-small">
              {text.is_finished && <CircleCheck aria-hidden className="size-4 text-good" />}
              <span className="min-w-0 truncate">{text.item_key}</span>
              <span className="flex-1" />
              {!what.isAsked && classes.length > 0 && (
                <span className="size-2 animate-pulse rounded-full bg-accent" />
              )}
              <span className="shrink-0">{numbers(text, what)}</span>
            </span>
            <Short text={text} what={what} />
          </Row>
        );
      })}
    </ul>
  );
}

/** The parts of a text with something in them, each cut to what stands around it. */
function Short({ text, what }: { text: Text; what: Drawn }) {
  const all = text.parts.map((part) => ({ part, marks: markedIn(part, what, text.is_finished) }));
  const some = all.filter((p) => p.marks.length);
  const shown = (some.length ? some : all).slice(0, MOST_PARTS);
  let left = some.slice(MOST_PARTS).reduce((sum, p) => sum + p.marks.length, 0);
  return (
    <>
      {shown.map(({ part, marks }) => {
        const source = part.passage.text;
        const short = excerpt(source, marks);
        left += short.left;
        return (
          <span key={part.target} dir="auto" className="mt-1 block text-pretty text-body leading-7">
            {part.name && (
              <span className="mr-2 font-[600] text-ink-2 text-small">{part.name}</span>
            )}
            {short.parts.map((range) => (
              <span key={range.start}>
                {range.start > 0 && " … "}
                <Words text={source} part={range} marks={marks} isNamed={false} />
              </span>
            ))}
            {short.parts.at(-1)!.end < source.length && " …"}
          </span>
        );
      })}
      {left > 0 && <span className="mt-1 block text-ink-3 text-small">and {count(left)} more</span>}
    </>
  );
}

function Row({
  isAt,
  label,
  onOpen,
  children,
}: {
  isAt: boolean;
  label: string;
  onOpen: () => void;
  children: React.ReactNode;
}) {
  const row = useRef<HTMLLIElement>(null);
  const wasAt = useRef(isAt);
  useEffect(() => {
    if (isAt && !wasAt.current) row.current?.scrollIntoView({ block: "nearest" });
    wasAt.current = isAt;
  }, [isAt]);
  return (
    <li ref={row} className="scroll-my-24">
      <button
        type="button"
        aria-label={label}
        onClick={onOpen}
        className={cn(
          "block w-full rounded-sm px-3 py-3.5 text-left transition-colors hover:bg-hover",
          isAt && "sm:bg-hover",
        )}
      >
        <span className="block max-w-[82ch]">{children}</span>
      </button>
    </li>
  );
}

/** One text as a whole, in the place of the others. */
export function LargeText({
  thing,
  texts,
  classes,
  results,
  alone,
  at,
  onMove,
  onClose,
}: Props & { thing: string; onMove: (by: number) => void; onClose: () => void }) {
  const text = texts[at]!;
  const what = drawn(text, classes, results, alone, FOR_NAMES);
  return (
    <figure>
      <Bar
        thing={thing}
        name={text.item_key}
        at={at}
        of={texts.length}
        said={numbers(text, what)}
        onMove={onMove}
        onClose={onClose}
      />
      <div className="max-w-[78ch] space-y-5 border-t pt-4">
        {text.parts.map((part) => (
          <section key={part.target}>
            {part.name && <h3 className="mb-1 font-[620] text-ink-2 text-small">{part.name}</h3>}
            <p dir="auto" className="whitespace-pre-wrap break-words text-body leading-8">
              <Words
                text={part.passage.text}
                part={{ start: 0, end: part.passage.text.length }}
                marks={markedIn(part, what, text.is_finished)}
                isNamed
              />
            </p>
          </section>
        ))}
      </div>
    </figure>
  );
}
