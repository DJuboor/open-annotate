/**
 * Questions and their answers, made for the keyboard: one question is active, digits choose an
 * option (for ratings the step itself), and answering moves on to the next open question.
 */
import { Check, CircleCheck, Sparkles, TriangleAlert } from "lucide-react";
import { type ReactNode, use, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { classLists } from "@/lib/labels";
import { bringIntoSight } from "@/lib/scroll";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Kbd, Meter, TextButton, toastError } from "@/ui";
import { EditorActionsProvider } from "../actions";
import { weightText } from "../chat/score";
import { useEditor, useOutdated, useProblems, useSession, useUndecided } from "../context";
import { answerIn, answersIn, goneOptions, isAsked, isSuggested, stillAsked } from "../required";
import { contentOf } from "../turns";
import type { Labels, Question } from "../types";
import { valueOfKey } from "./answerKeys";
import { FEW } from "./attributeKeys";
import { isScale, toggled, ValueField, Words } from "./fields";
import { useInstructions } from "./Instructions";
import { useLikely } from "./likely";
import { mostSaid, type Votes, votesOn } from "./votes";

/** A question about one part of the item, or about all of it. */
export interface Asked {
  question: Question;
  target?: string;
}
const keyOf = ({ question, target }: Asked) => (target ? `${question.id}@${target}` : question.id);

/** Who suggested the answer to a question, as far as that is known. */
const useSuggester = ({ question, target }: Asked) => {
  const session = useSession();
  return useEditor(() => session.suggestedBy(session.answerTo(question.id, target)?.id));
};

/** Stands beside a suggested answer until somebody chooses it or another one. */
export function Suggested({ asked, className }: { asked: Asked; className?: string }) {
  const name = useSuggester(asked);
  return (
    <span
      title={`Suggested by ${name ?? "a model"}. Choose it when it is right`}
      className={cn("inline-grid size-4.5 shrink-0 place-items-center text-accent-ink", className)}
    >
      <Sparkles className="size-3.5" aria-label="Suggested" />
    </span>
  );
}

/**
 * What a model gave as the reason for its answer, where people are not asked for one. The same
 * words for several answers stand only below the first.
 */
export function Reason({ asked }: { asked: Asked }) {
  const session = useSession();
  const name = useSuggester(asked);
  const note = useEditor(({ workspace: { label_schema } }) => {
    const { question, target } = asked;
    const noteOf = (id: string) => session.answerTo(id, target)?.data.note;
    const said = noteOf(question.id);
    if (!said || question.explain) return null;
    return label_schema.questions?.find((q) => noteOf(q.id) === said)?.id === question.id
      ? said
      : null;
  });
  if (!note) return null;
  return (
    <p className="mt-2 whitespace-pre-wrap text-pretty text-ink-2 text-small [overflow-wrap:anywhere]">
      {name && <span className="text-ink-3">{name}: </span>}
      {note}
    </p>
  );
}

/** What was chosen before the options changed, until somebody chooses again. */
export function Gone({ question, value }: { question: Question; value: unknown }) {
  const session = useSession();
  const gone = goneOptions(question, value);
  if (!gone.length) return null;
  const names = gone.map((id) => `“${session.nameOf(`${question.id}/${id}`)}”`).join(", ");
  return (
    <p className="mb-2 flex gap-2 text-bad">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      {names} {gone.length === 1 ? "is" : "are"} not offered any more. Choose again.
    </p>
  );
}

const FIELD = "textarea, input:not([type=range])";
const LAST = Number.MAX_SAFE_INTEGER; // the end of a text
/** Whether something can be written: an answer, a reason, or the name of one of many answers. */
const canWrite = ({ type, options, explain }: Question) =>
  explain || type === "text" || type === "number" || (options?.length ?? 0) > FEW;

/** From this many questions on it helps to see how many are left. */
const LONG = 8;

export function Questions({
  asked,
  enabled = true,
  onLed,
  render,
  className,
}: {
  asked: Asked[];
  /** Whether digits and arrows belong to the questions now. Classes use digits too. */
  enabled?: boolean;
  /** The keyboard, or an attempt to submit, led to a question here. */
  onLed?: () => void;
  /** Draws answers this list does not know, such as rankings. Return null for the usual. */
  render?: (asked: Asked, value: unknown, set: (value: unknown) => void) => ReactNode;
  className?: string;
}) {
  const session = useSession();
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const problems = useProblems();
  const outdated = useOutdated();
  const workspace = useEditor((s) => s.workspace);
  const answersNow = (all: Labels) =>
    answersIn(stillAsked(workspace.label_schema, contentOf(workspace), all));
  // biome-ignore lint/correctness/useExhaustiveDependencies: the function depends on nothing else
  const answers = useMemo(() => answersNow(labels), [labels, workspace]);
  const shownWith = (given: typeof answers) =>
    asked.filter(({ question, target }) => isAsked(question, given, target));
  const shown = shownWith(answers);
  const reminded = useEditor((s) => s.reminded);
  const [active, setActive] = useState<string | null>(null);
  const at = Math.max(
    0,
    shown.findIndex((a) => keyOf(a) === active),
  );
  const list = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const isPressed = useRef(false);

  const current = (a: Asked) => answerIn(answers, a.question.id, a.target)?.value;
  const placeOf = (a: Asked) =>
    list.current?.querySelector(`[data-question="${CSS.escape(keyOf(a))}"]`);
  const go = (index: number, among = shown) => {
    const next = among[Math.max(0, Math.min(among.length - 1, index))];
    if (!next) return;
    const place = placeOf(next);
    if (keyOf(next) !== active) moved.current = true;
    else if (place) bringIntoSight(place);
    setActive(keyOf(next));
  };
  const set = (a: Asked, value: unknown) => {
    // Pressing what a model suggested says that it is right. Pressing an own answer takes it away.
    const isGiven = value === null ? isLeft(a) : value !== "";
    session.answer(a.question.id, value, a.target);
    // One choice is enough for these, so go on unless a reason is wanted too.
    const { type, options, explain } = a.question;
    const complete =
      (["boolean", "select", "rating"].includes(type) && isGiven) ||
      (type === "multiselect" && options?.some((o) => o.alone && [value].flat().includes(o.id)));
    if (!complete || explain) return setActive(keyOf(a));
    // This answer may have opened the question that comes next.
    const now = shownWith(answersNow(session.state.labels));
    const next = now.findIndex((other) => keyOf(other) === keyOf(a)) + 1;
    if (next < now.length) go(next, now);
    else setActive(keyOf(a));
  };
  /** Where words go: the answer, or the reason once there is an answer. */
  const fieldOf = (a: Asked | undefined) => {
    const fields = a && placeOf(a)?.querySelectorAll<HTMLElement>(FIELD);
    return (a?.question.explain && fields?.[fields.length - 1]) || fields?.[0];
  };
  const write = (a: Asked | undefined) => {
    const field = fieldOf(a);
    if (field) bringIntoSight(field);
    field?.focus({ preventScroll: true });
    if (field instanceof HTMLTextAreaElement) field.setSelectionRange(LAST, LAST);
  };
  /** From inside a field to the question after or before it, and into its field if it has one. */
  const leaveField = (by: 1 | -1) => {
    const next = shown[at + by];
    if (!next) return;
    (document.activeElement as HTMLElement).blur();
    onLed?.();
    go(at + by);
    write(next);
  };
  const isLeft = (a: Asked) => isSuggested(answerIn(answers, a.question.id, a.target), labels);
  const takesEnter = (target: Element) => {
    const here = shown[at];
    if (!here) return false;
    const button = target.closest("button, a");
    // A click leaves the focus on the answer of the question before, which Enter would take away.
    const from = button?.closest("[data-question]")?.getAttribute("data-question");
    if (isLeft(here)) return !button || (!!from && from !== keyOf(here));
    if (!fieldOf(here)) return false;
    return (
      !button ||
      (!!from && (from !== keyOf(here) || button.getAttribute("aria-pressed") === "true"))
    );
  };

  useEffect(() => {
    if (!moved.current || !active) return;
    moved.current = false;
    const place = list.current?.querySelector(`[data-question="${CSS.escape(active)}"]`);
    if (place) bringIntoSight(place);
  }, [active]);

  const stepped = useEditor((s) => s.stepped);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody takes a step back
  useEffect(() => {
    const index = shown.findIndex((a) => keyOf(a) === stepped?.key);
    if (index >= 0) go(index);
  }, [stepped]);

  // The digits are for the current question from now on, so it has to be seen.
  const had = useRef(enabled);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the keys come to the questions
  useEffect(() => {
    const place = shown[at] && placeOf(shown[at]);
    if (enabled && !had.current && place) bringIntoSight(place);
    had.current = enabled;
  }, [enabled]);

  // A press gives the focus to what is under the mouse. What follows from it waits for the click.
  useEffect(() => {
    const letGo = () => {
      isPressed.current = false;
    };
    window.addEventListener("pointerup", letGo);
    window.addEventListener("pointercancel", letGo);
    return () => {
      window.removeEventListener("pointerup", letGo);
      window.removeEventListener("pointercancel", letGo);
    };
  }, []);

  // Where people only write, they begin at once. A phone would cover the work with its keyboard.
  const { isOpen: isReading } = useInstructions();
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the task opens, and when the instructions are read
  useEffect(() => {
    const { classes, relations } = workspace.label_schema;
    const [first] = shown;
    if (readOnly || classes?.length || relations?.length || first?.question.type !== "text") return;
    if (!window.matchMedia?.("(pointer: coarse)").matches) write(first);
  }, [isReading]);

  // Submitting goes to the question that its message names. Labels that no longer fit come first.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody submits, not when problems change
  useEffect(() => {
    if (!reminded || outdated.length) return;
    const [named] = problems;
    const first = shown.find((a) => !named?.annotation_id && named?.field === keyOf(a));
    if (!first) return;
    onLed?.();
    setActive(keyOf(first));
    // The sheet of a phone opens at the same time.
    const timer = setTimeout(() => {
      const place = placeOf(first);
      if (place) bringIntoSight(place, "start");
      // What wants words gets the caret: the answer, or the reason for it.
      place?.querySelector("textarea")?.focus({ preventScroll: true });
    }, 60);
    return () => clearTimeout(timer);
  }, [reminded]);

  const likely = useLikely();
  const undecided = !!useUndecided();
  const { votes, most } = useVotes(shown, undecided);
  const isMost =
    most.length === votes.size && most.every(({ of, value }) => isSame(current(of), value));
  const takeMost = () => {
    for (const { of, value } of most) session.answer(of.question.id, value, of.target);
  };

  // Alone, a question needs no mark that says where the keys go or whether it is answered.
  const isOnly = shown.length === 1;
  const open = shown.findIndex((a) => answerIn(answers, a.question.id, a.target) === undefined);
  const answered = shown.filter((a) => answerIn(answers, a.question.id, a.target)).length;

  // Where nothing else is to do, saying that the suggestion is right finishes the item as well.
  const submit = use(EditorActionsProvider)?.submit;
  const isAll = useEditor(({ workspace: { label_schema: s, work } }) => {
    const parts = [s.classes, s.relations, s.questions?.slice(1)];
    return work?.stage === "annotate" && !parts.some((some) => some?.length);
  });
  const finish = isAll && isOnly ? submit : undefined;

  const hasKeys = enabled && !readOnly && shown.length > 0;
  const choose = (keys: string) => ({
    keys,
    run: () => {
      const a = shown[at];
      const value = a && valueOfKey(a.question, keys);
      if (!a || value === undefined) return;
      if (a.question.type !== "multiselect") return set(a, value);
      set(a, toggled(a.question.options, current(a), String(value)));
    },
  });
  useShortcuts([..."1234567890"].map(choose), hasKeys);
  // Before the tools of an editor, which appear once its picture is there.
  useShortcuts(
    [
      // The minus is a step of some scales. On others it zooms out, as always.
      ...(shown[at] && valueOfKey(shown[at].question, "-") !== undefined ? [choose("-")] : []),
      ...(shown.some((a) => isLeft(a) || canWrite(a.question))
        ? [
            {
              keys: "enter",
              label: !shown.some(isLeft)
                ? "Write the answer"
                : finish
                  ? "Say that the suggestion is right, and submit"
                  : "Say that the suggestion is right, and go to the next one",
              group: shown.some(isLeft) ? "Suggestions" : "Questions",
              when: (e: KeyboardEvent) => takesEnter(e.target as Element),
              run: () => {
                if (!isLeft(shown[at]!)) return write(shown[at]);
                const { question, target } = shown[at]!;
                session.answer(question.id, null, target);
                if (finish) return void finish().catch(toastError);
                const next = shown.findIndex((a, i) => i > at && isLeft(a));
                go(next < 0 ? at + 1 : next);
              },
            },
          ]
        : []),
      {
        keys: "arrowdown",
        label: "Next question",
        group: "Questions",
        repeat: true,
        run: () => go(at + 1),
      },
      {
        keys: "arrowup",
        label: "Previous question",
        group: "Questions",
        repeat: true,
        run: () => go(at - 1),
      },
    ],
    hasKeys,
    true,
  );

  const isInField = (e: KeyboardEvent) =>
    !!list.current?.contains(e.target as Node) && (e.target as Element).matches(FIELD);
  useShortcuts(
    [
      {
        keys: "alt+arrowdown",
        label: "Next question, from inside a field",
        group: "Questions",
        inFields: true,
        when: isInField,
        run: () => leaveField(1),
      },
      {
        keys: "alt+arrowup",
        label: "Previous question, from inside a field",
        group: "Questions",
        inFields: true,
        when: isInField,
        run: () => leaveField(-1),
      },
    ],
    !readOnly && shown.length > 1 && shown.some((a) => canWrite(a.question)),
    true,
  );

  useShortcuts(
    [{ keys: "shift+m", label: "Take what most people said", group: "Questions", run: takeMost }],
    !readOnly && most.length > 0,
  );

  return (
    <div ref={list} className={cn("space-y-1", className)}>
      {votes.size > 0 && (!readOnly || undecided) && (
        <div className="flex min-h-9 items-center gap-2 px-3 text-ink-2">
          <span className="num flex-1">
            {plural(Math.max(...[...votes.values()].map((v) => v.people)), "vote")}
          </span>
          {undecided ? (
            <span className="text-ink-3">Nobody has decided yet</span>
          ) : most.length === 0 ? (
            <span className="text-ink-3">No answer has most votes</span>
          ) : (
            <Button
              size="sm"
              aria-pressed={isMost}
              icon={isMost ? Check : undefined}
              onClick={takeMost}
            >
              What most said
              <span className="pointer-coarse:hidden">
                <Kbd keys="shift+m" />
              </span>
            </Button>
          )}
        </div>
      )}
      {shown.length > LONG && (
        <p className="-mx-1.5 -top-2 sticky z-10 flex min-h-10 items-center gap-3 bg-surface px-4.5 text-ink-2 max-md:top-0 max-md:bg-raised">
          <Meter value={answered / shown.length} />
          <span className="num flex-1">
            {answered} of {shown.length}
          </span>
          {open >= 0 && !readOnly && answered > 0 && (
            <TextButton className="py-1 pointer-coarse:py-3" onClick={() => go(open)}>
              Next open
            </TextButton>
          )}
        </p>
      )}
      {shown.map((a, i) => {
        const { question, target } = a;
        const key = keyOf(a);
        // While nobody has decided, one of several answers is not that of the task.
        const isOpen = undecided && votes.has(key);
        const answer = isOpen ? undefined : answerIn(answers, question.id, target);
        const isActive = enabled && !readOnly && i === at;
        const suggested = isSuggested(answer, labels);
        const isAnswered = !!answer && !goneOptions(question, answer.value).length;
        const wrong = problems.some((p) => p.field === key);
        const heading = question.group && question.group !== shown[i - 1]?.question.group;
        const change = (value: unknown) => set(a, value);
        const scale = isScale(question);
        return (
          <div
            key={key}
            data-question={key}
            className={cn("scroll-mb-4", shown.length > LONG ? "scroll-mt-12" : "scroll-mt-2")}
          >
            {heading && (
              <h3 className="px-3 pt-5 pb-1 font-[640] text-body first:pt-1">{question.group}</h3>
            )}
            <fieldset
              onPointerDownCapture={() => {
                isPressed.current = true;
              }}
              // Before the answer that is clicked, which may lead to the next question.
              onClickCapture={() => setActive(key)}
              onFocus={() => {
                if (isPressed.current) return;
                setActive(key);
                onLed?.();
              }}
              className={cn(
                "rounded-sm px-3 transition-colors",
                scale ? "py-1" : "py-2.5",
                isActive && !isOnly && "bg-hover",
                wrong && "bg-bad-soft",
              )}
            >
              <legend className={cn("float-left", scale ? "w-2/5 py-1 pr-3" : "mb-1.5 w-full")}>
                <span className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 text-pretty font-[600] leading-snug">
                    {question.title}
                    {question.required && <span className="font-normal text-ink-3"> *</span>}
                    {question.explain && !answer && (
                      <span className="font-normal text-ink-3"> (with a reason)</span>
                    )}
                  </span>
                  {question.weight != null && !scale && (
                    <span className="num shrink-0 text-caption text-ink-3">
                      {weightText(question.weight)}
                    </span>
                  )}
                  {suggested ? (
                    <Suggested asked={a} />
                  ) : (
                    // Its place is there from the start, so that no title breaks into two lines.
                    !isOnly && (
                      <CircleCheck
                        className={cn(
                          "mx-0.5 mt-0.5 size-3.5 shrink-0 text-ink-3",
                          !isAnswered && "invisible",
                        )}
                        aria-label={isAnswered ? "Answered" : undefined}
                      />
                    )
                  )}
                </span>
                {question.help && (
                  <span className="mt-0.5 block text-caption text-ink-3">{question.help}</span>
                )}
              </legend>
              <div className={scale ? "overflow-hidden px-1 py-0.5" : "clear-both"}>
                <Gone question={question} value={answer?.value} />
                {render?.(a, answer?.value, change) ?? (
                  <ValueField
                    aria-label={question.title}
                    field={question}
                    value={answer?.value ?? null}
                    disabled={readOnly}
                    numbered={readOnly ? undefined : isActive}
                    suggested={suggested}
                    votes={votes.get(key)}
                    likely={target ? undefined : likely.options[question.id]}
                    onChange={change}
                  />
                )}
                <Reason asked={a} />
                {question.explain && answer && (
                  <Words
                    aria-label={`Reason for ${question.title}`}
                    placeholder="Why?"
                    disabled={readOnly}
                    value={answer.note ?? ""}
                    onChange={(note) => session.explain(question.id, note, target)}
                    className="mt-2"
                  />
                )}
              </div>
            </fieldset>
          </div>
        );
      })}
    </div>
  );
}

/** Which classes are not there is said beside the classes, unless more than that is asked for. */
function besideClasses(schema: Parameters<typeof classLists>[0]): ReadonlySet<string> {
  const lists = Object.values(classLists(schema)).map((list) => list.question);
  return new Set(lists.filter((q) => !q.required && !q.explain).map((q) => q.id));
}

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** How many people gave each answer, and the answers that most gave, until that is decided. */
function useVotes(shown: Asked[], undecided: boolean) {
  const others = useEditor((s) => s.workspace.others);
  const isReview = useSession().stage === "review" || undecided;
  return useMemo(() => {
    const votes = new Map<string, Votes>();
    const most: { of: Asked; value: unknown }[] = [];
    for (const of of isReview ? shown : []) {
      const found = votesOn(others, of.question, of.target);
      if (!found) continue;
      votes.set(keyOf(of), found);
      const value = mostSaid(of.question, found);
      if (value !== null) most.push({ of, value });
    }
    return { votes, most };
  }, [others, shown, isReview]);
}

/** The questions about the item as a whole, for editors where they stand next to classes. */
export function ItemQuestions() {
  const schema = useEditor((s) => s.workspace.label_schema);
  const asked = useMemo(() => {
    const elsewhere = besideClasses(schema);
    return (schema.questions ?? [])
      .filter((q) => (q.scope ?? "item") === "item" && !elsewhere.has(q.id))
      .map((question) => ({ question }));
  }, [schema]);
  const session = useSession();
  const hasClasses = !!schema.classes?.length;
  const answering = useEditor((s) => s.answering);
  const setAnswering = (on: boolean) => session.store.setState({ answering: on });
  const focused = answering || !hasClasses;
  useShortcuts(
    [
      {
        keys: "q",
        label: "Answer questions with the keyboard",
        group: "Questions",
        run: () => setAnswering(!answering),
      },
    ],
    asked.length > 0 && hasClasses,
  );
  // Only while the questions have the keys: otherwise Esc belongs to the tools.
  useShortcuts(
    [{ keys: "escape", run: () => setAnswering(false) }],
    answering && asked.length > 0 && hasClasses,
  );
  const box = useRef<HTMLDivElement>(null);
  // Working on something else gives the digits and arrows back to it.
  useEffect(() => {
    if (!answering) return;
    const leave = (e: PointerEvent) =>
      box.current?.contains(e.target as Node) || session.store.setState({ answering: false });
    window.addEventListener("pointerdown", leave);
    return () => window.removeEventListener("pointerdown", leave);
  }, [answering, session]);
  if (!asked.length) return null;
  return (
    <div
      ref={box}
      className={cn(
        "overflow-y-auto px-1.5 py-2 max-md:max-h-none max-md:shrink-0 max-md:overflow-visible",
        // Beside classes it leaves them room; alone it is what the panel is for.
        !schema.classes?.length
          ? "min-h-0"
          : cn("shrink-0 border-b", schema.classes.length > 4 ? "max-h-[50vh]" : "max-h-[64vh]"),
      )}
    >
      <Questions asked={asked} enabled={focused} onLed={() => hasClasses && setAnswering(true)} />
    </div>
  );
}
