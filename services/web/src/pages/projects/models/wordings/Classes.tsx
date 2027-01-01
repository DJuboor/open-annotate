/** What to look for: the classes with their wordings, how sure a model has to be, and the numbers. */
import { Plus, X } from "lucide-react";
import { type KeyboardEvent, type RefObject, useState } from "react";
import { cn } from "@/lib/cn";
import { count, percent } from "@/lib/format";
import { ReadAs, type SentenceModel } from "@/shell/Sentences";
import { IconButton, Input, Slider, Swatch, TextButton, Tooltip } from "@/ui";
import { type Change, MOST, type Wanted } from "./draft";
import type { ClassNumbers, Results, WordNumbers } from "./results";
import { work } from "./score";

/** What the items show alone: a class, or one wording of it. */
export interface Alone {
  id: string;
  word: number | null;
}

interface Props {
  classes: Wanted[];
  results: Results;
  wordings: Change;
  modelId: string;
  /** What reads sentences in this model, if anything does. */
  sentences: SentenceModel;
  items: number;
  pinned: Alone | null;
  onPin: (alone: Alone | null) => void;
  onPoint: (alone: Alone | null) => void;
  isPhone: boolean;
}

/** Where somebody types another wording for a class. */
export const fieldOf = (id: string): HTMLInputElement | null =>
  document.querySelector(`[data-wording="${CSS.escape(id)}"]`);

export const COLUMNS = "grid grid-cols-[minmax(0,1fr)_4.5rem_3.25rem_3.25rem] items-center gap-x-2";

export function Classes({ classes, results, isPhone, pinned, ...props }: Props) {
  const shown = isPhone ? classes.filter((c) => c.id === (pinned?.id ?? classes[0]?.id)) : classes;
  return (
    <ul className="space-y-1">
      {shown.map((c) => (
        <OneClass
          key={c.id}
          item={c}
          numbers={results.classes[classes.indexOf(c)]!}
          canCompare={results.canCompare}
          reporting={results.reporting}
          neighbors={classes.map((o) => o.id)}
          pinned={pinned?.id === c.id ? pinned : null}
          {...props}
        />
      ))}
    </ul>
  );
}

function OneClass({
  item,
  numbers,
  canCompare,
  reporting,
  neighbors,
  wordings,
  modelId,
  sentences,
  items,
  pinned,
  onPin,
  onPoint,
}: Omit<Props, "classes" | "results" | "isPhone"> & {
  item: Wanted;
  numbers: ClassNumbers;
  canCompare: boolean;
  reporting: number;
  neighbors: string[];
}) {
  const { limit, isScored, proposal } = numbers;
  const [typed, setTyped] = useState("");
  const isPinned = pinned?.word === null;
  return (
    <li
      className={cn("-mx-3 rounded-md px-3 py-2 transition-colors", pinned && "bg-hover")}
      data-class={item.id}
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-pressed={isPinned}
          onClick={() => onPin(isPinned ? null : { id: item.id, word: null })}
          onPointerEnter={(e) => e.pointerType === "mouse" && onPoint({ id: item.id, word: null })}
          onPointerLeave={() => onPoint(null)}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-xs text-left font-[620] text-body hover:text-accent-ink pointer-coarse:min-h-11"
        >
          <span className="truncate">{item.name}</span>
        </button>
        {item.isNew && (
          <IconButton
            icon={X}
            size="xs"
            label={`Take out “${item.name}”`}
            onClick={() => wordings.removeClass(item.id)}
          />
        )}
        {isScored && (
          <>
            <span className="w-28 shrink-0">
              <Slider
                aria-label={`How sure the model has to be of “${item.name}”`}
                value={Math.round(limit * 100)}
                min={10}
                max={90}
                step={1}
                onChange={(v) => wordings.setLimit(modelId, item.id, v / 100)}
              />
            </span>
            <Tooltip
              content={`Finds of “${item.name}” count from ${percent(limit)} sure on`}
              keys="+"
            >
              <span className="num w-9 shrink-0 text-right font-[560] text-small">
                {percent(limit)}
              </span>
            </Tooltip>
          </>
        )}
      </div>
      {!isScored && (
        <p className="text-pretty text-ink-3 text-small">
          The model gives no score, so a limit would do nothing. All that it finds counts.
        </p>
      )}
      <ul>
        {item.words.map((word, n) => (
          <li
            key={word.text}
            className={cn(COLUMNS, "group/word min-h-8 text-small pointer-coarse:min-h-11")}
            onPointerEnter={(e) => e.pointerType === "mouse" && onPoint({ id: item.id, word: n })}
            onPointerLeave={() => onPoint(null)}
          >
            <span className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                aria-pressed={pinned?.word === n}
                onClick={() => onPin(pinned?.word === n ? null : { id: item.id, word: n })}
                className={cn(
                  "flex h-7 min-w-0 items-center gap-2 rounded-[9px] pr-2.5 pl-2 transition-colors hover:bg-pressed pointer-coarse:h-11",
                  pinned?.word === n && "bg-pressed font-[600]",
                )}
              >
                <Swatch color={word.color} />
                <span dir="auto" className="truncate">
                  {word.text}
                </span>
              </button>
              {item.words.length > 1 && (
                <IconButton
                  icon={X}
                  size="xs"
                  label={`Stop looking for “${word.text}”`}
                  className="opacity-0 focus-visible:opacity-100 group-hover/word:opacity-100 pointer-coarse:opacity-100"
                  onClick={() => {
                    onPin(null);
                    onPoint(null);
                    wordings.remove(item.id, word.text);
                  }}
                />
              )}
            </span>
            <Numbers numbers={numbers.words[n]!} canCompare={canCompare} items={items} />
          </li>
        ))}
      </ul>
      {item.words.length < MOST ? (
        <Another
          item={item}
          wordings={wordings}
          neighbors={neighbors}
          typed={typed}
          onType={setTyped}
        />
      ) : (
        <p className="pl-2 text-ink-3 text-small leading-8">A class has up to {MOST} wordings.</p>
      )}
      <ReadAs
        words={[...item.words.map((w) => w.text), typed]}
        by={sentences}
        isTyped={!!typed}
        className="pl-2"
      />
      {canCompare && <Verdict numbers={numbers} reporting={reporting} />}
      {proposal !== null && Math.abs(proposal - limit) > 0.001 && (
        <TextButton
          className="ml-2 text-small pointer-coarse:min-h-11"
          onClick={() => wordings.setLimit(modelId, item.id, proposal)}
        >
          Least work from {percent(proposal)} on
        </TextButton>
      )}
    </li>
  );
}

function Numbers({
  numbers: { count: judged, finds, only, asked, isUnknown, hasFailed },
  canCompare,
  items,
}: {
  numbers: WordNumbers;
  canCompare: boolean;
  items: number;
}) {
  if (isUnknown)
    return <span className="col-span-3 text-right text-warn">The model does not know it</span>;
  if (!asked || (canCompare && !judged))
    return (
      <span className="col-span-3 text-right text-ink-3">
        {hasFailed ? "No answer" : "Asking…"}
      </span>
    );
  const isPart = asked < items;
  const look = cn("num text-right transition-colors", isPart && "text-ink-3");
  if (!canCompare) {
    return (
      <>
        <span className={look}>{count(finds)}</span>
        <span className={look}>{only === null ? "" : count(only)}</span>
        <span className="num text-right text-ink-3">{isPart && `${asked}/${items}`}</span>
      </>
    );
  }
  const left = work(judged!);
  return (
    <>
      <span className={look}>
        {count(judged!.found)}
        <span className="text-ink-3"> of {count(judged!.labels)}</span>
      </span>
      <span className={look}>{count(judged!.wrong)}</span>
      <span className={cn(look, "font-[620]")}>{left === null ? "–" : Math.round(left)}</span>
    </>
  );
}

/** How good all wordings of a class are together, in items that nobody chose by. */
function Verdict({
  numbers: { count: judged, range, items },
  reporting,
}: {
  numbers: ClassNumbers;
  reporting: number;
}) {
  const left = judged && work(judged);
  return (
    <p className={cn(COLUMNS, "num min-h-7 text-ink-3 text-small")}>
      <span className="text-pretty pl-2">
        {judged && items === reporting ? (
          <>
            In the other {reporting}
            {range && `: ${Math.round(range[0])} to ${Math.round(range[1])}`}
          </>
        ) : (
          items > 0 && `In ${items} of the other ${reporting}`
        )}
      </span>
      {judged && (
        <>
          <span className="text-right">
            {count(judged.found)} of {count(judged.labels)}
          </span>
          <span className="text-right">{count(judged.wrong)}</span>
          <span className="text-right">{left === null ? "–" : Math.round(left)}</span>
        </>
      )}
    </p>
  );
}

/** A field for another wording. It stays open, so that one can follow the other. */
function Another({
  item,
  wordings,
  neighbors,
  typed,
  onType,
}: {
  item: Wanted;
  wordings: Change;
  neighbors: string[];
  typed: string;
  onType: (typed: string) => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    const next = neighbors[neighbors.indexOf(item.id) + step];
    if (step && next) {
      e.preventDefault();
      fieldOf(next)?.focus();
    }
    if (e.key === "Escape") e.currentTarget.blur();
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const wrong = wordings.add(item.id, typed);
        setProblem(wrong);
        if (!wrong) onType("");
      }}
    >
      <Input
        size="xs"
        className="my-0.5 border-transparent pl-2 pointer-coarse:h-11"
        data-wording={item.id}
        aria-label={`Another wording for “${item.name}”`}
        aria-invalid={!!problem || undefined}
        placeholder="Another wording"
        maxLength={100}
        autoComplete="off"
        enterKeyHint="search"
        value={typed}
        onChange={(e) => {
          onType(e.target.value);
          setProblem(null);
        }}
        onKeyDown={onKeyDown}
      />
      {problem && (
        <p role="alert" className="mt-1 text-bad text-small">
          {problem}
        </p>
      )}
    </form>
  );
}

/** A field for something that the label schema does not have yet. */
export function NewClass({
  wordings,
  isFirst,
  example,
  sentences,
  field,
}: {
  wordings: Change;
  isFirst: boolean;
  example: string;
  sentences: SentenceModel;
  field: RefObject<HTMLInputElement | null>;
}) {
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const wrong = wordings.addClass(typed);
        setProblem(wrong);
        if (!wrong) setTyped("");
      }}
    >
      <div className="flex gap-2">
        <Input
          ref={field}
          size={isFirst ? "lg" : "sm"}
          autoFocus={isFirst}
          aria-label="Something else to look for"
          aria-invalid={!!problem || undefined}
          placeholder={isFirst ? example : "Something else to look for"}
          maxLength={100}
          autoComplete="off"
          enterKeyHint="search"
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            setProblem(null);
          }}
          onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
        />
        {typed.trim() && (
          <IconButton
            type="submit"
            icon={Plus}
            variant="secondary"
            size={isFirst ? "lg" : "sm"}
            label="Look for it"
            keys="enter"
          />
        )}
      </div>
      <ReadAs words={[typed]} by={sentences} isTyped className="mt-2" />
      {problem && (
        <p role="alert" className="mt-1 text-bad text-small">
          {problem}
        </p>
      )}
    </form>
  );
}
