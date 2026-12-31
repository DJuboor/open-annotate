/** Comparing responses: which of two is better, and all of them from best to worst. */
import { Equal, GripVertical, X } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { comparedInWords, comparisons } from "@/lib/labels";
import { useShortcuts } from "@/lib/shortcuts";
import { Kbd, TextButton } from "@/ui";
import { useEditor } from "../context";
import { ChoiceButton } from "../panels/fields";
import type { Question } from "../types";
import { type Asked, turned } from "./content";
import { useChat } from "./context";
import { useWords } from "./words";

/**
 * The steps from "A is much better" to "B is much better", as they stand on the screen: A at the
 * left, B at the right. The keys from 1 on are the same.
 */
export function Preference({
  question,
  value,
  suggested,
  disabled,
  numbered,
  set,
}: {
  question: Question;
  value: unknown;
  suggested: boolean;
  disabled: boolean;
  /** The keys belong to it now, so it shows the digits. */
  numbered: boolean;
  set: (value: unknown) => void;
}) {
  const { compared } = useWords();
  if (!compared)
    return <p className="text-ink-3">There is only one response, so nothing to compare.</p>;
  const sides = [...compared].sort() as [string, string];
  const chosen = typeof value === "number" ? turned(value, compared) : null;
  const steps = comparisons(question);
  return (
    <div
      className="grid gap-1 @3xl:gap-1.5"
      style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
    >
      {steps.map((step, i) => {
        const words = comparedInWords(question, step, sides);
        const side = step && sides[step < 0 ? 0 : 1];
        return (
          <ChoiceButton
            key={step}
            pressed={chosen === step}
            suggested={suggested}
            disabled={disabled}
            number={numbered ? i + 1 : undefined}
            title={words}
            onClick={() => set(chosen === step ? null : turned(step, compared))}
            className="h-14 flex-col justify-center gap-0 px-0 text-center @3xl:h-10 @3xl:flex-row @3xl:gap-1.5 @3xl:px-1.5 pointer-coarse:px-0"
          >
            <span className="sr-only">{words}</span>
            <span aria-hidden className="@3xl:hidden font-[640] text-body leading-5">
              {side || "="}
            </span>
            <span aria-hidden className="@3xl:hidden text-micro leading-4">
              {step ? words.split(" ")[2] : "equal"}
            </span>
            <span aria-hidden className="@max-3xl:hidden text-pretty leading-tight">
              {words}
            </span>
          </ChoiceButton>
        );
      })}
    </div>
  );
}

/** What was chosen, in words that can be read from afar. */
export function Verdict({ question, value }: { question: Question; value: unknown }) {
  const { compared } = useWords();
  if (!compared || typeof value !== "number") return null;
  return (
    <p className="shrink-0 font-[620] text-heading leading-6" aria-live="polite">
      {comparedInWords(question, value, compared)}
    </p>
  );
}

/**
 * Responses from best to worst. The answer is stored once every response has its place, so a
 * half finished ranking never counts as an answer.
 */
export function Ranking({
  asked,
  value,
  active,
  set,
}: {
  asked: Asked;
  value: unknown;
  active: boolean;
  set: (value: unknown) => void;
}) {
  const { order: all, content, flow } = useChat();
  const { letterOf } = useWords();
  // A model that failed to answer has no place in the ranking.
  const order = all.filter((r) => content.responses.includes(r));
  const readOnly = useEditor((s) => s.readOnly);
  const [started, setStarted] = useState<string[][] | null>(null);
  const [tied, setTied] = useState(false);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const groups = started ?? (Array.isArray(value) ? (value as string[][]) : []);
  const placed = new Set(groups.flat());
  const left = order.filter((r) => !placed.has(r.id));

  const change = (next: string[][]) => {
    const full = next.filter((g) => g.length);
    const complete = full.flat().length === order.length;
    setStarted(complete ? null : full);
    setTied(false);
    if (complete) set(full);
    else if (value) flow.session.answer(asked.question.id, []);
  };
  const without = (id: string) => groups.map((g) => g.filter((x) => x !== id));
  const append = (id: string) => {
    if (placed.has(id)) return;
    if (tied && groups.length) change([...groups.slice(0, -1), [...groups.at(-1)!, id]]);
    else change([...groups, [id]]);
  };
  const back = () => {
    const last = groups.at(-1);
    if (last) change([...groups.slice(0, -1), last.slice(0, -1)]);
  };
  /** Drops a response as a tie with a group, or on a line of its own before it. */
  const drop = (at: number, tie: boolean) => {
    setOver(null);
    setDragged(null);
    if (!dragged) return;
    const rest = without(dragged);
    change(
      tie
        ? rest.map((g, i) => (i === at ? [...g, dragged] : g))
        : [...rest.slice(0, at), [dragged], ...rest.slice(at)],
    );
  };
  const split = (at: number) =>
    change(groups.flatMap((g, i) => (i === at ? g.map((id) => [id]) : [g])));

  useShortcuts(
    [
      ...order.slice(0, 9).map((r, i) => ({ keys: String(i + 1), run: () => append(r.id) })),
      {
        keys: "t",
        label: "The next response ties with the last one",
        group: "Ranking",
        run: () => setTied(groups.length > 0 && !tied),
      },
      { keys: "backspace", label: "Take the last one back", group: "Ranking", run: back },
    ],
    active && !readOnly,
  );

  const target = (key: string, at: number, tie: boolean) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragged) return;
      e.preventDefault();
      setOver(key);
    },
    onDragLeave: () => setOver(null),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      drop(at, tie);
    },
  });
  const chip = (id: string) => (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys do what dragging does
    <span
      key={id}
      draggable={!readOnly}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", letterOf(id));
        setDragged(id);
      }}
      onDragEnd={() => setDragged(null)}
      data-response={letterOf(id)}
      className={cn(
        "inline-flex h-8 items-center gap-1 rounded-sm bg-raised pr-1 pl-1 font-[600] shadow-card pointer-coarse:h-11 pointer-coarse:pl-2",
        !readOnly && "cursor-grab active:cursor-grabbing",
        dragged === id && "opacity-40",
      )}
    >
      <GripVertical className="size-3.5 text-ink-4 pointer-coarse:hidden" aria-hidden />
      {letterOf(id)}
      {!readOnly && (
        <button
          type="button"
          aria-label={`Take ${letterOf(id)} out`}
          onClick={() => change(without(id))}
          className="grid size-5 place-items-center rounded-xs text-ink-4 hover:text-ink pointer-coarse:size-10"
        >
          <X className="size-3" aria-hidden />
        </button>
      )}
    </span>
  );
  const gap = (at: number) => (
    <div
      {...target(`gap${at}`, at, false)}
      className={cn(
        "-my-1 @3xl:-mx-1 relative z-10 h-3 @3xl:my-0 @3xl:h-auto @3xl:w-3 @3xl:shrink-0",
        !dragged && "pointer-events-none",
      )}
    >
      {over === `gap${at}` && (
        <span className="absolute inset-x-0 top-1 h-0.5 bg-accent @3xl:inset-y-0 @3xl:right-auto @3xl:left-1.25 @3xl:h-auto @3xl:w-0.5" />
      )}
    </div>
  );

  return (
    // Below several texts it is one line, because the texts need the height.
    <div className="select-none @3xl:flex @3xl:flex-wrap @3xl:items-center @3xl:gap-x-3 @3xl:gap-y-1">
      {groups.length > 0 && (
        <ol className="@3xl:flex @3xl:flex-wrap @3xl:gap-y-1">
          {groups.map((group, i) => (
            <li key={group.join()} className="@3xl:flex">
              {gap(i)}
              <div
                {...target(`group${i}`, i, true)}
                className={cn(
                  "flex min-h-9 items-center gap-2 rounded-sm bg-pressed px-2 py-1",
                  over === `group${i}` && "outline-2 outline-accent",
                )}
              >
                <span className="num w-4 text-ink-3">{i + 1}</span>
                <span className="flex flex-1 flex-wrap items-center gap-1.5">
                  {group.map((id, k) => (
                    <span key={id} className="inline-flex items-center gap-1.5">
                      {k > 0 && <Equal className="size-3.5 text-ink-3" aria-label="ties with" />}
                      {chip(id)}
                    </span>
                  ))}
                </span>
                {!readOnly && group.length > 1 && (
                  <TextButton className="text-caption" onClick={() => split(i)}>
                    Split
                  </TextButton>
                )}
                {!readOnly && i > 0 && (
                  <button
                    type="button"
                    title="Ties with the one before"
                    aria-label={`Rank ${i + 1} ties with the one before`}
                    onClick={() =>
                      change([
                        ...groups.slice(0, i - 1),
                        [...groups[i - 1]!, ...group],
                        ...groups.slice(i + 1),
                      ])
                    }
                    className="grid size-6 place-items-center rounded-xs text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:size-11"
                  >
                    <Equal className="size-3.5" aria-hidden />
                  </button>
                )}
              </div>
            </li>
          ))}
          {gap(groups.length)}
        </ol>
      )}
      {left.length > 0 && !readOnly && (
        <div
          {...target("end", groups.length, false)}
          className="mt-1 @3xl:mt-0 @3xl:flex @3xl:items-center @3xl:gap-3"
        >
          <p className="mb-1.5 text-caption text-ink-3 @3xl:mb-0">
            {groups.length === 0
              ? "Which one is best?"
              : tied
                ? "Which one is just as good?"
                : "Which one is next?"}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {left.map((r) => (
              // biome-ignore lint/a11y/noStaticElementInteractions: the button inside does the same
              <span
                key={r.id}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", letterOf(r.id));
                  setDragged(r.id);
                }}
                onDragEnd={() => setDragged(null)}
              >
                <ChoiceButton
                  pressed={false}
                  number={active ? order.indexOf(r) + 1 : undefined}
                  onClick={() => append(r.id)}
                  className="min-w-11 justify-center font-[600]"
                >
                  {letterOf(r.id)}
                </ChoiceButton>
              </span>
            ))}
            {groups.length > 0 && (
              <ChoiceButton pressed={tied} onClick={() => setTied(!tied)}>
                Ties with the last one
                {active && <Kbd keys="t" />}
              </ChoiceButton>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
