/**
 * Everything that is asked about a chat, on one sheet beside its texts, and nothing of it folded.
 * What is asked about several responses alike is one row, with a column for each of them.
 */
import { ChevronDown, ChevronUp, List } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { bringIntoSight } from "@/lib/scroll";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Kbd, Textarea, TextButton, Tooltip } from "@/ui";
import { useEditor, useProblems, useSession } from "../context";
import { PanelHint, useSmall } from "../Frame";
import { choicesOf } from "../panels/answerKeys";
import { useMeant } from "../panels/Choices";
import { isScale, toggled, ValueField } from "../panels/fields";
import { Gone, Reason, Suggested } from "../panels/Questions";
import { isSuggested } from "../required";
import type { Question } from "../types";
import { Counts } from "./Criteria";
import { type Asked, type Criterion, isAgainst, type Part } from "./content";
import { useAnswers, useChat, useFocus, useLabeling } from "./context";
import { Marks, Options, Segments, Tick } from "./controls";
import { Faces, namesOf } from "./Faces";
import { isPressed } from "./flow";
import { byAnswer, disputed, inWords, type Said, useOthers } from "./others";
import { RubricWriter } from "./RubricWriter";
import { isCounted, scoreOf, scoreText } from "./score";
import { Preference, Ranking, Verdict } from "./Verdict";
import { useWords } from "./words";

export interface Block {
  id: string;
  /** What it is about, where there is more than one thing to answer about. */
  name?: string;
  help?: string | null;
  /** One part, or several that are asked the same, which are columns then. */
  parts: Part[];
  /** All parts of its kind, where there are too many for columns. It has the one that is read. */
  of?: Part[];
  /** Opens the list of all of them, where that is not in view. */
  onList?: () => void;
}

/** More parts than this do not fit next to each other. */
export const COLUMNS = 4;
/** The width of the sheet by how many columns it has: a name for each answer, and room for two. */
export const WIDTHS = [368, 368, 408, 472, 544];
/** Criteria that come with an item are sentences, mostly two or three lines of this width. */
export const WIDTHS_FOR_CRITERIA = [480, 480, 520, 560, 600];
/** Somebody writes them there, with points and tags beside each. */
export const WIDTH_TO_WRITE = 600;
const NAMES: Record<string, string> = {
  context: "Documents",
  responses: "Responses",
  item: "Overall",
};
const kindOf = (part: Part): string => part.id.split("/", 1)[0]!;

/**
 * What is asked about a chat, in the order of the label schema. Of messages, and of anything else
 * that there is too much of, the questions show about the one that is read.
 */
export function useBlocks(onList?: () => void): Block[] {
  const { flow, questions } = useChat();
  const small = useSmall();
  const at: Record<string, string> = {
    messages: useFocus((f) => f.message),
    context: useFocus((f) => f.document),
    responses: useFocus((f) => f.response),
  };
  const asked = flow.parts.filter((p) => p.questions.length);
  const kinds = [...new Set(asked.map(kindOf))];
  return kinds.map((kind) => {
    const parts = asked.filter((p) => kindOf(p) === kind);
    const head = headOf(parts[0]!, questions);
    // On a phone whoever goes through sentences about a response has that one in front of them.
    const isOneByOne = small && parts.length > 1 && parts[0]!.questions.some((a) => !!a.criterion);
    if (kind !== "messages" && parts.length <= COLUMNS && !isOneByOne)
      return { id: kind, name: kinds.length > 1 ? NAMES[kind] : undefined, ...head, parts };
    const all = flow.parts.filter((p) => kindOf(p) === kind);
    const now = all.find((p) => p.id === at[kind]) ?? parts[0]!;
    const isList = kind === "messages";
    return { id: kind, ...head, parts: [now], of: all, onList: isList ? onList : undefined };
  });
}

/** What is asked about each criterion stands once above all of them, and not in every row. */
export function headOf({ questions: [first] }: Part, questions: Question[]) {
  if (!first?.criterion) return undefined;
  const { title, help } = questions.find((q) => q.scope === "criterion")!;
  return { name: title, help };
}

/** The width of a column: for a mark, for a mark above points, or for two answers. */
export function useCells(parts: Part[]): string {
  const { flow } = useChat();
  const marks = parts.length > 1 ? parts[0]!.questions.filter((a) => flow.isTicked(a)) : [];
  if (!marks.length) return "[--cell:4.5rem] pointer-coarse:[--cell:5.75rem]";
  return marks.some((a) => a.question.weight)
    ? "[--cell:3.25rem]"
    : "[--cell:2.5rem] pointer-coarse:[--cell:3rem]";
}

export function AnswerSheet({
  blocks,
  onTall,
  className,
  children,
}: {
  blocks: Block[];
  /** What is asked before these, and is put together in another way. */
  children?: ReactNode;
  /** Is told how many pixels the question takes that is asked now. */
  onTall?: (pixels: number) => void;
  className?: string;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  useTall(sheet, onTall);
  useLed(sheet);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: only a click of the mouse leaves the focus there
    <div
      ref={sheet}
      // The keys go on from here: Enter and Space do not press the same answer once more.
      onClick={(e) => e.detail > 0 && (e.target as Element).closest("button")?.blur()}
      className={cn("divide-y text-small", className)}
    >
      {children}
      {blocks.map((block) => (
        <BlockOf key={block.id} {...block} />
      ))}
    </div>
  );
}

/** Brings the question that a key led to into sight, with the caret where it waits for words. */
function useLed(sheet: React.RefObject<HTMLElement | null>) {
  const { flow } = useChat();
  const small = useSmall();
  const move = useFocus((f) => f.move);
  const write = useFocus((f) => f.write);
  // biome-ignore lint/correctness/useExhaustiveDependencies: every move counts, also to the same place
  useEffect(() => {
    const key = flow.asked?.key;
    // Nothing is asked as long as answers are being written, and what comes is at the top.
    if (!key) {
      if (small) bringIntoSight(sheet.current!, "start");
      return;
    }
    const find = (name: string) =>
      sheet.current?.querySelector<HTMLElement>(`[data-${name}="${CSS.escape(key)}"]`);
    const row = find("ask")?.closest("[data-row]");
    // Before somebody does anything, what stands above it stays where it is.
    const isInSight = !move && !small && row && row.getBoundingClientRect().top < innerHeight - 160;
    // On a phone there is mostly room for one, so it stands at the top.
    if (row && !isInSight) bringIntoSight(row, small ? "start" : "nearest");
    if (!move) return;
    const field = write && find(write)?.querySelector<HTMLElement>("textarea, input");
    if (field) {
      field.focus({ preventScroll: true });
      bringIntoSight(field);
      // Another answer has mostly another reason: typing replaces the old one.
      if (write === "note") (field as HTMLTextAreaElement).select();
    } else if (document.activeElement?.matches("textarea, input"))
      (document.activeElement as HTMLElement).blur();
  }, [flow, move, write]);
}

/** Measures the question that is asked now, or else the first, with what has to stay above it. */
function useTall(sheet: React.RefObject<HTMLElement | null>, onTall?: (pixels: number) => void) {
  const { flow } = useChat();
  const readKey = () => flow.asked?.key;
  const byFocus = useFocus(readKey);
  const key = useAnswers(readKey) ?? byFocus;
  useLayoutEffect(() => {
    const row = sheet.current
      ?.querySelector(key ? `[data-ask="${CSS.escape(key)}"]` : "[data-row]")
      ?.closest<HTMLElement>("[data-row]");
    if (!row || !onTall) return;
    const above = Number.parseFloat(getComputedStyle(row).scrollMarginTop) || 0;
    const watch = new ResizeObserver(() => onTall(row.offsetHeight + above));
    watch.observe(row);
    return () => watch.disconnect();
  }, [sheet, key, onTall]);
}

interface Row {
  id: string;
  question: Question;
  criterion?: Criterion;
  /** For each part, or nothing where the question does not apply to it now. */
  cells: (Asked | null)[];
}

/** The questions about these parts that apply now: a row for each, with a place for each part. */
function useRows(parts: Part[]): Row[] {
  const { flow } = useChat();
  // What is asked depends on the answers, so list the keys to draw again only when they change.
  const keys = useAnswers(() =>
    parts
      .flatMap((p) => flow.asks(p))
      .map((a) => a.key)
      .join("\n"),
  ).split("\n");
  return (parts[0]?.questions ?? [])
    .map(({ key: id, question, criterion }, i) => {
      const asked = parts.map((p) => p.questions[i]!);
      const cells = asked.map((a) => (keys.includes(a.key) ? a : null));
      return { id, question, criterion, cells };
    })
    .filter((row) => row.cells.some(Boolean));
}

function BlockOf({ name, help, parts, of, onList }: Block) {
  const small = useSmall(); // there the bar above the sheet says which step it is
  const [part] = parts as [Part];
  const isEmpty = !useRows(parts).length;
  const cells = useCells(parts);
  if (isEmpty && !of) return null;
  return (
    <section aria-label={name ?? part.name} className={cn(cells, "px-1.5 py-2.5")}>
      {of ? (
        <>
          {!(small && kindOf(part) === "messages") && (
            <OneOf part={part} all={of} onList={onList} />
          )}
          {name && <p className="px-2.5 pb-1 font-[560]">{name}</p>}
        </>
      ) : parts.length > 1 ? (
        <Letters parts={parts} name={name} />
      ) : (
        name && !small && <h2 className="px-2.5 py-1 font-[620]">{name}</h2>
      )}
      {help && <p className="px-2.5 pb-1.5 text-pretty text-caption text-ink-3">{help}</p>}
      {isEmpty && <NothingAsked part={part} />}
      <Rows parts={parts} isNamed={!!name && !(small && parts.length === 1)} />
      {of && kindOf(part) === "messages" && <Rest />}
    </section>
  );
}

/** All questions about one part, or about several that are asked the same. */
export function Rows({
  parts,
  isNamed,
}: {
  parts: Part[];
  /** A heading stands above them, which stays in sight with the first one. */
  isNamed?: boolean;
}) {
  const { flow, questions: all } = useChat();
  const rows = useRows(parts);
  const [part] = parts as [Part];
  const questions = rows.map((row) => row.question);
  const isCounting = (row: Row) => row.cells.some((a) => a && isCounted(a));
  const counted = rows.filter(isCounting);
  const marked = rows.filter((row) => row.cells.some((a) => a && flow.isTicked(a)));
  // One heading above everything says nothing that the place does not say already, and one above
  // nearly every question only takes the room of the next.
  const groups = new Set(questions.map((q) => q.group)).size;
  const headed = groups > 1 && questions.length >= 2 * groups;
  return (
    <>
      {rows.map(({ id, question, criterion, cells }, i) => {
        const { group } = question;
        const begins = i > 0 && !!criterion !== !!rows[i - 1]!.criterion;
        const own = rows.filter((r) => r.question.group === group);
        const allOptional =
          headed && !!group && own.length > 1 && own.every((r) => !r.question.required);
        return (
          <div
            key={id}
            className={cn(
              i === 0 && isNamed && "[&>[data-row]]:scroll-mt-9",
              begins && "mt-2 border-t pt-2",
            )}
          >
            {begins && criterion && (
              <h2 className="px-2.5 pb-1 font-[620]">
                {all.find((q) => q.scope === "criterion")!.title}
              </h2>
            )}
            {headed && group && group !== questions[i - 1]?.group && (
              <div
                className={cn(
                  "flex flex-wrap items-baseline justify-end gap-x-3 px-2.5 pb-0.5",
                  i > 0 && "pt-3",
                )}
              >
                <h3 className="min-w-0 flex-[1_1_7rem] font-semibold">
                  {group}
                  {allOptional && <span className="font-normal text-ink-3"> (optional)</span>}
                </h3>
                <Scores rows={own.filter(isCounting)} />
              </div>
            )}
            {parts.length > 1 ? (
              <AskEach parts={parts} row={cells} question={question} saysOptional={!allOptional} />
            ) : (
              <Ask part={part} asked={cells[0]!} saysOptional={!allOptional} />
            )}
          </div>
        );
      })}
      {parts.length > 1 && marked.length > 1 && <NoToRest rows={marked} />}
      {counted.length > 1 && (
        <div className="mt-2 flex flex-wrap items-baseline justify-end gap-x-3 border-t px-2.5 pt-2 font-semibold">
          <span className="min-w-0 flex-[1_1_7rem]">Points</span>
          <Scores rows={counted} />
        </div>
      )}
    </>
  );
}

/** Which one of many the questions below are about, and the way to the next. */
export function OneOf({ part, all, onList }: { part: Part; all: Part[]; onList?: () => void }) {
  const { flow } = useChat();
  const kind = part.name.split(" ")[0]!.toLowerCase();
  return (
    <header className="flex items-center gap-0.5 pb-1 pl-2.5">
      <h2 className="num flex-1 font-[620]">
        {part.name.length > 1 ? part.name : `Response ${part.name}`}
        {all.length > 1 && <span className="font-normal text-ink-3"> of {all.length}</span>}
      </h2>
      {onList && <IconButton icon={List} label="All steps" size="xs" onClick={onList} />}
      {all.length > 1 && (
        <>
          <IconButton
            icon={ChevronUp}
            label={`Previous ${kind}`}
            keys="k"
            size="xs"
            onClick={() => flow.step(-1)}
          />
          <IconButton
            icon={ChevronDown}
            label={`Next ${kind}`}
            keys="j"
            size="xs"
            onClick={() => flow.step(1)}
          />
        </>
      )}
    </header>
  );
}

/** Why there is nothing to answer about a step. */
function NothingAsked({ part }: { part: Part }) {
  const { flow } = useChat();
  const end = useAnswers(() => flow.endBefore(part));
  return (
    <PanelHint>
      {end ? (
        <>
          {end.name} ended it, so this one needs no answer.{" "}
          <TextButton onClick={() => flow.goTo(end.id)}>Go to {end.name.toLowerCase()}</TextButton>
        </>
      ) : (
        "Nothing is asked about this one."
      )}
    </PanelHint>
  );
}

/** One press for all steps where nothing is wrong. */
function Rest() {
  const { flow } = useChat();
  const readOnly = useEditor((s) => s.readOnly);
  const words = useAnswers(() => {
    const usual = flow.usual();
    if (!usual) return "";
    const { name, targets, isAll } = usual;
    const what = `${targets.length} ${flow.parts[0]!.name.split(" ")[0]!.toLowerCase()}s`;
    return isAll ? `${name} for all ${what}` : `${name} for the ${what} that are left`;
  });
  if (!words || readOnly) return null;
  return (
    <div className="px-2.5 pt-1 pb-0.5">
      <Tooltip content="Everything that has no answer yet gets this one" keys="a">
        <Button size="sm" className="w-full" onClick={() => flow.answerRest()}>
          {words}
        </Button>
      </Tooltip>
    </div>
  );
}

/** Above the columns whose they are. A click brings that text into view. */
export function Letters({ parts, name }: { parts: Part[]; name?: string }) {
  const { flow } = useChat();
  const at = useFocus((f) => (f.part === "item" ? "" : f.part));
  return (
    <div className="-top-px sticky z-10 flex items-center justify-end bg-surface px-2.5 py-1 max-md:bg-raised">
      <h2 className="min-w-0 flex-1 truncate font-[620]">{name}</h2>
      {parts.map((part) => (
        <span key={part.id} className="grid w-(--cell) place-items-center">
          <button
            type="button"
            onClick={() => flow.goTo(part.id)}
            aria-label={part.name.length > 1 ? part.name : `Response ${part.name}`}
            className={cn(
              "grid h-6 min-w-7 place-items-center rounded-[7px] px-1.5 font-[640] transition-colors pointer-coarse:h-9 pointer-coarse:min-w-11",
              at === part.id ? "bg-ink text-canvas" : "bg-pressed text-ink hover:bg-line-2",
            )}
          >
            {letterOf(part)}
          </button>
        </span>
      ))}
    </div>
  );
}
/** "A" for a response, "3" for the third document. */
const letterOf = ({ name }: Part): string => name.split(" ").at(-1)!;

/** What the criteria answered so far add up to, in the column of each part. */
function Scores({ rows }: { rows: Row[] }) {
  const columns = (rows[0]?.cells ?? []).map((_, i) => rows.flatMap((r) => r.cells[i] ?? []));
  const texts = useAnswers((answers) =>
    columns
      .map((asked) => {
        const score = scoreOf(asked, answers);
        return score ? scoreText(score) : "";
      })
      .join("\n"),
  ).split("\n");
  if (!texts.some(Boolean)) return null;
  return texts.map((text, i) => (
    <span
      key={i}
      className={cn(
        "num font-normal text-caption text-ink-2",
        columns.length > 1 && "w-(--cell) -ml-3 text-center",
      )}
    >
      {text}
    </span>
  ));
}

/** What is known about a question at its place: the answers, and whether the keys are here. */
function useAsked({ key }: { key: string }) {
  const { flow } = useChat();
  const readOnly = useEditor((s) => s.readOnly);
  const answer = useAnswers((a) => a.get(key));
  const suggested = useEditor((s) => isSuggested(answer, s.labels));
  const focused = useFocus((f) => !f.isWriting && flow.asked?.key === key);
  const labeling = useLabeling();
  const said = useOthers().get(key);
  const active = focused && !labeling && !readOnly;
  return { answer, suggested, said, disabled: readOnly, active };
}

/** The place of a question: a click anywhere in it gives it the keys. */
function useTouch(part: Part, { key }: Asked) {
  const { flow } = useChat();
  return {
    "data-ask": key,
    // Not when the button goes down: another question would open, and this one would move away.
    onClickCapture: () => flow.touch(part.id, key),
    onFocus: (e: React.FocusEvent) =>
      e.target.matches(":focus-visible") && flow.touch(part.id, key),
  };
}

const ROW = "rounded-md px-2.5 py-2 transition-colors duration-200";
const HERE = "pointer-fine:bg-accent-soft/60";

/** Short enough to stand on the line of its question. */
const isBrief = (question: Question): boolean =>
  question.type === "boolean" || (isInARow(question) && lettersIn(question) <= 12);
const lettersIn = ({ options }: Question): number =>
  (options ?? []).reduce((sum, o) => sum + o.name.length, 0);
/** A few short words are one row. */
const isInARow = (question: Question): boolean => {
  const count = question.options?.length ?? 0;
  return question.type === "select" && count <= 4 && lettersIn(question) + count * 3 <= 46;
};

function Title({
  asked,
  saysOptional,
  className,
  children,
}: {
  /** The same question about one part or several. */
  asked: Asked[];
  saysOptional: boolean;
  className?: string;
  /** What follows the words. */
  children?: ReactNode;
}) {
  const { question, criterion } = asked[0]!;
  const wrong = useProblems().some((p) => asked.some((a) => a.key === p.field));
  const differ = disputed(useOthers(), asked).size > 0;
  return (
    <div className={cn("min-w-0", className)}>
      <p
        className={cn(
          "text-pretty",
          // A page of sentences in bold would be hard to read. Some criteria are a page themselves.
          criterion
            ? "whitespace-pre-line leading-normal [overflow-wrap:anywhere]"
            : "font-[560] leading-snug",
          wrong && "text-bad",
        )}
      >
        {question.title}
        {!question.required && saysOptional && (
          <span className="font-normal text-ink-3"> (optional)</span>
        )}
        {(criterion || question.weight != null) && (
          <>
            {" "}
            <Counts
              points={criterion?.points ?? question.weight!}
              isShown={question.weight != null}
            />
          </>
        )}
        {differ && (
          <span className="whitespace-nowrap font-[580] text-caption text-need-ink">
            {" "}
            People differ
          </span>
        )}
        {children}
      </p>
      {question.help && (
        <p className="mt-0.5 text-pretty text-caption text-ink-3">{question.help}</p>
      )}
      <Meanings question={question} />
    </div>
  );
}

/** Says what the options mean, or only their names. It stays so for all questions and tasks. */
function Meanings({ question }: { question: Question }) {
  const [meant, setMeant] = useMeant(question.options);
  if (!question.options?.some((o) => o.description)) return null;
  return (
    <TextButton className="text-caption" onClick={() => setMeant(!meant)}>
      {meant ? "Show only the names" : "What they mean"}
    </TextButton>
  );
}

function Ask({ part, asked, saysOptional }: { part: Part; asked: Asked; saysOptional: boolean }) {
  const { question } = asked;
  const { answer, suggested, active } = useAsked(asked);
  const brief = isBrief(question);
  return (
    <fieldset
      aria-label={question.title}
      data-row
      data-active={active || undefined}
      {...useTouch(part, asked)}
      // In a rubric, the criterion is what the keys are for.
      className={cn(ROW, active && question.type !== "rubric" && HERE)}
    >
      <div
        className={cn(
          brief && "flex flex-wrap items-start gap-x-3 gap-y-1.5",
          isScale(question) && "grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-3",
        )}
      >
        <Title
          asked={[asked]}
          saysOptional={saysOptional}
          className={cn(brief ? "flex-[1_1_10rem] pt-1.5" : !isScale(question) && "mb-1.5")}
        >
          {suggested && <Suggested asked={asked} className="ml-2 align-middle" />}
        </Title>
        <Gone question={question} value={answer?.value} />
        <Control asked={asked} className={brief ? "ml-auto min-w-27" : undefined} />
        {question.type === "preference" && <Verdict question={question} value={answer?.value} />}
      </div>
      <Below asked={asked} />
    </fieldset>
  );
}

/** The control for the answer to one question about one part. */
function Control({ asked, className }: { asked: Asked; className?: string }) {
  const { flow } = useChat();
  const { question, key } = asked;
  const { answer, suggested, disabled, active, said } = useAsked(asked);
  const [meant] = useMeant(question.options);
  const value = answer?.value;
  const set = (value: unknown) => flow.answer(asked, value);
  const look = { suggested, disabled, numbered: active, said };
  const options = question.options ?? [];
  const several = question.type === "multiselect";

  if (question.type === "preference")
    return <Preference question={question} value={value} set={set} {...look} />;
  if (question.type === "ranking") return <Ranking value={value} active={active} set={set} />;
  if (question.type === "rubric") return <RubricWriter asked={asked} />;
  if (question.type === "text")
    return <Text asked={asked} value={(value as string | undefined) ?? ""} />;
  if (question.type === "boolean" || question.type === "rating")
    return (
      <Segments
        choices={choicesOf(question)}
        value={value}
        onPick={set}
        {...look}
        className={cn("num", className)}
      />
    );
  if (!meant && isInARow(question))
    return (
      <Segments
        choices={choicesOf(question).map((c, i) => ({ ...c, title: options[i]?.description }))}
        value={value}
        onPick={set}
        {...look}
        className={className}
      />
    );
  if (isPressed(question)) {
    const chosen = ((several ? value : value != null && [value]) || []) as string[];
    return (
      <Options
        options={options}
        several={several}
        chosen={chosen}
        onPick={(id) => set(several ? toggled(options, chosen, id) : id === value ? null : id)}
        meant={meant}
        {...look}
      />
    );
  }
  return (
    <div data-value={key}>
      <ValueField
        aria-label={question.title}
        field={question}
        value={value ?? null}
        disabled={disabled}
        numbered={active}
        suggested={suggested}
        onChange={set}
      />
    </div>
  );
}
/** The same question about several parts. */
function AskEach({
  parts,
  row,
  question,
  saysOptional,
}: {
  parts: Part[];
  /** Nothing where the question does not apply to that part now. */
  row: (Asked | null)[];
  question: Question;
  saysOptional: boolean;
}) {
  const { flow } = useChat();
  const labeling = useLabeling();
  const readOnly = useEditor((s) => s.readOnly);
  const here = useFocus((f) => !f.isWriting && row.some((a) => a && flow.asked?.key === a.key));
  const suggested = useEditor((s) =>
    row.find((a) => a && isSuggested(flow.answers.get(a.key), s.labels)),
  );
  const [meant] = useMeant(question.options);
  const isTable = question.type === "select" || question.type === "multiselect";
  const isMarks = flow.isTicked(row.find((a) => a !== null)!);
  const isCells = question.type === "boolean" && !isMarks;
  const options = question.options ?? [];
  const title = (
    <Title
      asked={row.filter((a) => a !== null)}
      saysOptional={saysOptional}
      className={isMarks ? "flex-1 pt-1" : isCells ? "flex-[1_1_11rem] pt-1" : "mb-1"}
    >
      {suggested && <Suggested asked={suggested} className="ml-2 align-middle" />}
    </Title>
  );
  if (isMarks)
    return (
      <Marked
        parts={parts}
        row={row}
        name={question.title}
        title={title}
        isHere={here && !labeling && !readOnly}
      />
    );
  return (
    <div
      data-row
      // Below the letters, which stay at the top.
      className={cn(
        ROW,
        "scroll-mt-9 pointer-coarse:scroll-mt-11",
        here && !labeling && !readOnly && HERE,
      )}
    >
      {isCells ? (
        <div className="flex flex-wrap items-start gap-y-1">
          {title}
          <div className="ml-auto flex">
            {row.map((asked, i) =>
              asked ? (
                <Cell key={asked.key} part={parts[i]!} asked={asked} />
              ) : (
                <span key={parts[i]!.id} className="w-(--cell)" />
              ),
            )}
          </div>
        </div>
      ) : isTable ? (
        <>
          {title}
          <div
            className="grid grid-flow-col"
            style={{
              gridTemplateColumns: `minmax(0, 1fr) repeat(${parts.length}, var(--cell))`,
              gridTemplateRows: `repeat(${options.length}, auto)`,
            }}
          >
            <ul className="row-span-full grid grid-rows-subgrid">
              {options.map((o) => (
                <li
                  key={o.id}
                  title={o.description ?? undefined}
                  className="grid content-center border-line border-t py-1.25 pr-2 leading-snug"
                >
                  {o.name}
                  {meant && (
                    <span className="text-pretty text-caption text-ink-2">{o.description}</span>
                  )}
                </li>
              ))}
            </ul>
            {row.map((asked, i) =>
              asked ? (
                <Column key={asked.key} part={parts[i]!} asked={asked} />
              ) : (
                <span key={parts[i]!.id} className="row-span-full" />
              ),
            )}
          </div>
        </>
      ) : (
        <>
          {title}
          <div className="space-y-1.5">
            {row.map(
              (asked, i) => asked && <Line key={asked.key} part={parts[i]!} asked={asked} />,
            )}
          </div>
        </>
      )}
      {row.map(
        (asked, i) =>
          asked && (
            <Below key={asked.key} asked={asked} letter={letterOf(parts[i]!)} part={parts[i]} />
          ),
      )}
    </div>
  );
}

/** What is true of which of several responses: a mark for each of them. */
function Marked({
  parts,
  row,
  name,
  title,
  isHere,
}: {
  parts: Part[];
  row: (Asked | null)[];
  name: string;
  title: ReactNode;
  isHere: boolean;
}) {
  const { flow } = useChat();
  // The keys come to the row, and the response stays that somebody has in front of them.
  const touch = () => {
    const { part } = flow.store.getState();
    const at = parts.findIndex((p, i) => p.id === part && row[i]);
    const to = at < 0 ? row.findIndex(Boolean) : at;
    flow.touch(parts[to]!.id, row[to]!.key);
  };
  return (
    <fieldset
      aria-label={name}
      data-row
      data-active={isHere || undefined}
      onClickCapture={touch}
      className={cn(ROW, "min-w-0 scroll-mt-9", isHere && HERE)}
    >
      <div className="flex items-start gap-x-2.5">
        {title}
        {/* They stay below the letters while somebody reads a long criterion. */}
        <div className="sticky top-10 grid justify-items-end gap-1">
          <div className="flex">
            {row.map((asked, i) =>
              asked ? (
                <Mark key={asked.key} part={parts[i]!} asked={asked} />
              ) : (
                <span key={parts[i]!.id} className="w-(--cell)" />
              ),
            )}
          </div>
          {/* As tall in every row, so that nothing moves when the keys go to the next one. */}
          <div className="flex h-5 items-center gap-3 pr-[calc((var(--cell)-1.75rem)/2)] text-caption">
            {isHere && <RowActions row={row.filter((a) => a !== null)} />}
          </div>
        </div>
      </div>
      {row.map((asked) => asked && <Reason key={asked.key} asked={asked} />)}
    </fieldset>
  );
}

function Mark({ part, asked }: { part: Part; asked: Asked }) {
  const { flow } = useChat();
  const { answer, suggested, disabled, said } = useAsked(asked);
  return (
    <span data-ask={asked.key} className="grid w-(--cell)">
      <Tick
        letter={part.name}
        value={answer?.value}
        onPress={() => flow.tick(asked)}
        isAgainst={isAgainst(asked)}
        suggested={suggested}
        disabled={disabled}
        said={said}
      />
    </span>
  );
}

/** What one press does for the whole row that has the keys. */
function RowActions({ row }: { row: Asked[] }) {
  const { flow } = useChat();
  const state = useAnswers((answers) => {
    if (row.some((a) => flow.suggested(a))) return "suggested";
    const left = row.filter((a) => !answers.has(a.key)).length;
    return left === row.length ? "open" : left ? "begun" : "done";
  });
  const action = (words: string, keys: string, run: () => void) => (
    <TextButton onClick={run} className="inline-flex items-center gap-1">
      {words}
      <Kbd keys={keys} className="pointer-coarse:hidden" />
    </TextButton>
  );
  if (state === "suggested") return action("That is right", "enter", () => flow.agree());
  if (state === "begun") return action("No to the rest", "enter", () => flow.agree());
  return (
    state === "open" && (
      <>
        {action("All", "1", () => flow.tickRow(row, true))}
        {action("None", "2", () => flow.tickRow(row, false))}
      </>
    )
  );
}

/** For those who press only what is true: one press says no to everything they left. */
function NoToRest({ rows }: { rows: Row[] }) {
  const { flow } = useChat();
  const readOnly = useEditor((s) => s.readOnly);
  const marks = rows.flatMap((row) => row.cells.filter((a) => a !== null));
  const left = useAnswers(() => flow.unticked(marks).length);
  const run = () => flow.noToRest(marks);
  useShortcuts(
    [{ keys: "shift+enter", label: "No to all marks that are left", group: "Questions", run }],
    left > 0 && !readOnly,
    true, // the same keys take all names that a model suggested, once no mark is left
  );
  if (!left || readOnly) return null;
  return (
    <div className="px-2.5 pt-1 pb-0.5">
      <Tooltip content="Every mark that still shows a letter becomes a no" keys="shift+enter">
        <Button size="sm" className="w-full" onClick={run}>
          No to the {left} that are left
        </Button>
      </Tooltip>
    </div>
  );
}

/** Yes or no about one of several parts. */
function Cell({ part, asked }: { part: Part; asked: Asked }) {
  const { flow } = useChat();
  const { question } = asked;
  const { answer, suggested, disabled, active, said } = useAsked(asked);
  return (
    <fieldset
      aria-label={`${question.title} ${part.name}`}
      data-active={active || undefined}
      {...useTouch(part, asked)}
      className="grid w-(--cell) px-0.75"
    >
      <Segments
        choices={choicesOf(question)}
        value={answer?.value}
        onPick={(value) => flow.answer(asked, value)}
        suggested={suggested}
        disabled={disabled}
        said={said}
        most={2}
        className={cn(
          "[&>button]:min-h-7.5 [&>button]:flex-1 [&>button]:px-0 pointer-coarse:[&>button]:min-h-11",
          active && "shadow-[0_0_0_3px_var(--accent-soft)] border-accent/50",
        )}
      />
    </fieldset>
  );
}

/** The marks of one part in a table of options. */
function Column({ part, asked }: { part: Part; asked: Asked }) {
  const { flow } = useChat();
  const { question } = asked;
  const { answer, suggested, disabled, active, said } = useAsked(asked);
  const value = answer?.value;
  const several = question.type === "multiselect";
  const options = question.options ?? [];
  const chosen = ((several ? value : value != null && [value]) || []) as string[];
  return (
    // No fieldset: it does not share the rows of the table.
    <div
      role="group"
      aria-label={`${question.title} ${part.name}`}
      data-active={active || undefined}
      {...useTouch(part, asked)}
      className={cn("row-span-full grid grid-rows-subgrid", active && "bg-surface/70")}
    >
      <Marks
        name={part.name}
        options={options}
        several={several}
        chosen={chosen}
        onPick={(id) =>
          flow.answer(asked, several ? toggled(options, chosen, id) : id === value ? null : id)
        }
        suggested={suggested}
        disabled={disabled}
        numbered={active}
        said={said}
      />
    </div>
  );
}

/** One of several parts on a line of its own, for answers that are wider than a column. */
function Line({ part, asked }: { part: Part; asked: Asked }) {
  const { active } = useAsked(asked);
  return (
    <fieldset
      aria-label={`${asked.question.title} ${part.name}`}
      data-active={active || undefined}
      {...useTouch(part, asked)}
      className="flex items-start gap-2.5"
    >
      <span aria-hidden className="w-3.5 shrink-0 pt-1.5 font-[640] text-ink-2">
        {letterOf(part)}
      </span>
      <div className="min-w-0 flex-1">
        <Gone question={asked.question} value={undefined} />
        <Control asked={asked} />
      </div>
    </fieldset>
  );
}

/** What belongs to an answer: why it is so, and what others said. */
function Below({ asked, letter, part }: { asked: Asked; letter?: string; part?: Part }) {
  const { flow } = useChat();
  const session = useSession();
  const { question, key, target } = asked;
  const { answer, disabled, said } = useAsked(asked);
  const why = answer && question.explain;
  return (
    <>
      {letter && part && <Gone question={question} value={answer?.value} />}
      <Reason asked={asked} />
      {why && (
        <div data-note={key} className="mt-2 flex items-start gap-2.5">
          {letter && <span className="w-3.5 shrink-0 pt-1.5 font-[640] text-ink-2">{letter}</span>}
          <Textarea
            rows={1}
            aria-label={`Reason for ${question.title}${letter ? ` ${letter}` : ""}`}
            placeholder="Why?"
            disabled={disabled}
            value={answer.note ?? ""}
            onChange={(e) => session.explain(question.id, e.target.value, target)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey) return;
              e.preventDefault();
              if (answer.note) flow.advance();
            }}
            className="scroll-my-2 px-2.5 py-1.5 text-small"
          />
        </div>
      )}
      {said && <SaidByOthers asked={asked} said={said} letter={why && letter ? "" : letter} />}
    </>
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
    <div data-value={asked.key}>
      <Textarea
        rows={asked.question.required ? 2 : 1}
        aria-label={asked.question.title}
        disabled={readOnly}
        value={value}
        onChange={(e) => session.answer(asked.question.id, e.target.value, asked.target)}
        onKeyDown={(e) => {
          // As in every other field of the sheet, Enter goes on. An answer to train on has lines.
          const isDone = !value || flow.suggested(asked) || !asked.question.rewrites;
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
    </div>
  );
}

/** What others wrote. Answers that can be pressed show themselves who chose them. */
function SaidByOthers({
  asked,
  said,
  letter,
}: {
  asked: Asked;
  said: Said[];
  /** Whose column it is, or nothing but its space where the line above says so. */
  letter?: string;
}) {
  const { letterOf, compared } = useWords();
  const chosen = useEditor((s) => s.comparing);
  const shown = chosen ? said.filter((s) => s.who.id === chosen) : said;
  const answers = isPressed(asked.question)
    ? []
    : byAnswer(shown).map(({ value, said }) => ({
        text: inWords(asked.question, value, letterOf, compared),
        said,
      }));
  // The reason in the field above is not said once more, unless somebody looks at one person.
  const own = useAnswers((a) => a.get(asked.key)?.note);
  const reasons = reasonsOf(shown)
    .filter(([note]) => chosen || note !== own)
    .map(([note, said]) => ({ text: `“${note}”`, said }));
  if (!answers.length && !reasons.length) return null;
  return (
    <div className="mt-2 flex gap-2.5 text-caption">
      {letter !== undefined && (
        <span className="w-3.5 shrink-0 font-[640] text-ink-2">{letter}</span>
      )}
      <ul className="min-w-0 flex-1 space-y-1">
        {[...answers, ...reasons].map(({ text, said }) => (
          <li key={text} className="flex items-start gap-1.5" title={namesOf(said)}>
            <Faces of={said} className="mt-0.5" />
            <span className="min-w-0 flex-1 whitespace-pre-wrap text-pretty text-ink-2">
              {text}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Every reason once, with the people who gave it. */
function reasonsOf(said: Said[]): [note: string, said: Said[]][] {
  const reasons = new Map<string, Said[]>();
  for (const one of said)
    if (one.note) reasons.set(one.note, [...(reasons.get(one.note) ?? []), one]);
  return [...reasons];
}
