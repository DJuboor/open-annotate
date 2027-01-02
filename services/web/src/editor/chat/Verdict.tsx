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
import { turned } from "./content";
import { useChat } from "./context";
import { Segments } from "./controls";
import type { Said } from "./others";
import { useWords } from "./words";

/**
 * The steps from "A is much better" to "B is much better", as they stand on the screen: A at the
 * left, B at the right. The keys from 1 on are the same. Below them stand the words of the two
 * ends and of the middle, and then those of what was chosen.
 */
export function Preference({
  question,
  value,
  suggested,
  disabled,
  numbered,
  said,
  set,
}: {
  question: Question;
  value: unknown;
  suggested: boolean;
  disabled: boolean;
  /** The keys belong to it now, so it shows the digits. */
  numbered: boolean;
  said?: Said[];
  set: (value: unknown) => void;
}) {
  const { compared } = useWords();
  if (!compared)
    return <p className="text-ink-3">There is only one response, so nothing to compare.</p>;
  const sides = [...compared].sort() as [string, string];
  const chosen = typeof value === "number" ? turned(value, compared) : null;
  const steps = comparisons(question);
  const wordsOf = (step: number) => comparedInWords(question, step, sides);
  const at = chosen === null ? -1 : steps.indexOf(chosen);
  return (
    <div>
      <Segments
        choices={steps.map((step, i) => ({
          key: String(i + 1),
          value: step,
          name: wordsOf(step),
          title: wordsOf(step),
        }))}
        value={chosen}
        onPick={(step) => set(step === null ? null : turned(step as number, compared))}
        labelOf={({ name }) => <span className="sr-only">{name}</span>}
        said={said?.map((s) => ({ ...s, value: turned(s.value as number, compared) }))}
        className="num bg-transparent p-0 [&>button]:min-w-0 [&>button]:flex-1 [&>button]:bg-pressed [&>button]:px-0"
        {...{ numbered, suggested, disabled }}
      />
      {/* One line in both cases, so that nothing below it moves. */}
      <p
        aria-hidden
        className={cn(
          "mt-1 flex h-4.5 text-caption",
          at < 0
            ? "justify-between text-ink-3"
            : [
                "font-[580]",
                at < (steps.length - 1) / 2
                  ? "justify-start"
                  : at > (steps.length - 1) / 2
                    ? "justify-end"
                    : "justify-center",
              ],
        )}
      >
        {at < 0
          ? [steps[0]!, ...(steps.includes(0) ? [0] : []), steps.at(-1)!].map((step) => (
              <span key={step}>{wordsOf(step)}</span>
            ))
          : wordsOf(chosen!)}
      </p>
    </div>
  );
}

/**
 * Responses from best to worst. The answer is stored once every response has its place, so a
 * half finished ranking never counts as an answer.
 */
export function Ranking({
  value,
  active,
  set,
}: {
  value: unknown;
  active: boolean;
  set: (value: unknown) => void;
}) {
  const { order: all, content } = useChat();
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
    else if (value) set([]);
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
      className={cn("-my-1 relative z-10 h-3", !dragged && "pointer-events-none")}
    >
      {over === `gap${at}` && <span className="absolute inset-x-0 top-1 h-0.5 bg-accent" />}
    </div>
  );

  return (
    <div className="select-none">
      {groups.length > 0 && (
        <ol>
          {groups.map((group, i) => (
            <li key={group.join()}>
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
        <div {...target("end", groups.length, false)} className="mt-1">
          <p className="mb-1.5 text-caption text-ink-3">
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
