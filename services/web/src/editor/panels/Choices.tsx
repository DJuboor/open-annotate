/**
 * Choosing among the options of a question or attribute. A few are buttons with a digit each. Many
 * are buttons too, and are found by typing the beginning of a name or a word of what it means.
 * What each option means can stay in sight, which is one tap on a phone, where nothing hovers.
 */
import { BookOpenText, Check, Search, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { create } from "zustand";
import { cn } from "@/lib/cn";
import { bringIntoSight } from "@/lib/scroll";
import { useShortcuts } from "@/lib/shortcuts";
import { AlsoCalled, Avatar, IconButton, Kbd, search, Tooltip } from "@/ui";
import type { Attribute } from "../types";
import { FEW } from "./attributeKeys";
import { LIKELY } from "./likely";
import type { Votes } from "./votes";

export type Option = NonNullable<Attribute["options"]>[number];

const IN_FULL = 60; // a longer list scrolls by itself
const SHOWN = 8; // results; who needs more of them types another letter
const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];

const MEANINGS = "oa-meanings";
const useMeanings = create<{ on: boolean | null }>()(() => ({ on: null }));
function setMeanings(on: boolean): void {
  localStorage.setItem(MEANINGS, on ? "1" : "0");
  useMeanings.setState({ on });
}
/** Whether what these options mean is in sight, as somebody chose last, and how to change that. */
export function useMeant(options: Option[] = []): [boolean, (on: boolean) => void] {
  const on = useMeanings((s) => s.on);
  const isKnown = options.some((o) => o.description);
  return [isKnown && (on ?? localStorage.getItem(MEANINGS) === "1"), setMeanings];
}

const CHOICE = cn(
  "inline-flex min-h-8.5 min-w-0 items-center gap-2 rounded-sm bg-pressed px-3 py-1.5 text-left font-[540] leading-snug transition-[background-color,color,scale] pointer-coarse:min-h-11 pointer-coarse:px-4",
  "not-aria-pressed:enabled:hover:bg-line-2 enabled:active:scale-[0.97] disabled:cursor-default not-aria-pressed:disabled:text-ink-3",
  "aria-pressed:bg-accent aria-pressed:text-on-accent",
);
/** In a narrow column many answers are a list of names, and only what is chosen is filled. */
const LISTED =
  "pointer-fine:@max-xs:min-h-7.5 pointer-fine:@max-xs:w-full pointer-fine:@max-xs:bg-transparent pointer-fine:@max-xs:px-2";
/** What a model would choose: marked, but not yet as sure as what a person chose. */
const SUGGESTED =
  "aria-pressed:bg-accent-soft aria-pressed:text-accent-ink aria-pressed:shadow-[inset_0_0_0_1.5px_var(--accent)]";

export function ChoiceButton({
  pressed,
  suggested,
  onClick,
  disabled,
  number,
  keys,
  isWaiting = false,
  votes,
  title,
  className,
  children,
}: {
  pressed: boolean;
  /** A model pressed it, and nobody has said yet that it is right. */
  suggested?: boolean;
  onClick: () => void;
  disabled?: boolean;
  /** The digit that chooses it. */
  number?: number;
  /** The key that chooses it, where that is more than a digit. */
  keys?: string;
  /** Its key does something else now. The button stays as wide, so that none moves under the mouse. */
  isWaiting?: boolean;
  /** How many people said this, for whoever decides between them. */
  votes?: number;
  title?: string | null;
  className?: string;
  children: ReactNode;
}) {
  // While its key waits, the name stands in the middle again, by half of the key's place.
  let shift: string | undefined;
  if (isWaiting && keys) shift = "pointer-fine:-translate-x-2.75";
  else if (isWaiting && number !== undefined) shift = "pointer-fine:-translate-x-1.75";
  // Keys that are pressed together would make every choice wider. They are in the tooltip.
  const chord = keys?.includes("+") ? keys : undefined;
  return (
    <Tooltip content={title ?? (chord && children)} keys={chord}>
      <button
        type="button"
        aria-pressed={pressed}
        aria-keyshortcuts={number?.toString()}
        disabled={disabled}
        onClick={onClick}
        className={cn(CHOICE, suggested && SUGGESTED, className)}
      >
        {number !== undefined && (
          <span
            aria-hidden
            className={cn(
              "num text-caption opacity-60 pointer-coarse:hidden",
              isWaiting && "invisible",
            )}
          >
            {number}
          </span>
        )}
        {keys && !chord && (
          <span className={cn("-ml-1 pointer-coarse:hidden", isWaiting && "invisible")}>
            <Kbd keys={keys} inverted={pressed} />
          </span>
        )}
        {/* Always the same element, because one that is replaced during a click loses the click. */}
        <span className={shift ?? "contents"}>{children}</span>
        {!!votes && (
          <span
            title={`${votes} of the people who labeled it said this`}
            className={cn(
              "num -mr-1.5 min-w-5.5 rounded-full px-1.5 text-center font-[640] text-caption",
              pressed ? "bg-on-accent/20" : "bg-surface text-ink",
            )}
          >
            {votes}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

const countOf = (votes: Votes | null | undefined, value: unknown) =>
  votes?.given.find((v) => v.value === value)?.count;

interface ChoicesProps {
  options: Option[];
  chosen: string[];
  /** Whether several can be chosen, so that some may have to stand alone. */
  several: boolean;
  onPick: (id: string) => void;
  /** Takes an answer away, also one that a model suggested. */
  onRemove?: (id: string) => void;
  disabled?: boolean;
  /**
   * Whether the keys belong to it now: digits for a few options, letters for many. Leave it out
   * where they never do.
   */
  active?: boolean;
  /** The key of an option, where several fields share the digits. */
  keysOf?: (option: string) => string | undefined;
  suggested?: boolean;
  /** What others said, while somebody decides between them. */
  votes?: Votes | null;
  /** Those that the item probably has, the likeliest first. */
  likely?: string[];
  "aria-label"?: string;
}

export function Choices(props: ChoicesProps) {
  return props.options.length > FEW ? <Many {...props} /> : <Buttons {...props} digits />;
}

/** The key of an option, as the digits of a keyboard stand. */
const digitOf = (index: number) => (index < 10 ? (index + 1) % 10 : undefined);

function Buttons({
  options,
  chosen,
  several,
  onPick,
  disabled,
  active,
  keysOf,
  suggested,
  votes,
  digits = false,
}: ChoicesProps & { digits?: boolean }) {
  const [isRow] = useMeant(options);
  const button = (option: Option) => {
    const digit = active !== undefined && digits ? digitOf(options.indexOf(option)) : undefined;
    const pressed = chosen.includes(option.id);
    return (
      <ChoiceButton
        key={option.id}
        pressed={pressed}
        suggested={suggested}
        disabled={disabled}
        title={isRow ? null : option.description}
        // An answer that is called 3 needs no 3 in front of it.
        number={String(digit) === option.name ? undefined : digit}
        isWaiting={active === false}
        keys={digits ? keysOf?.(option.id) : undefined}
        votes={countOf(votes, option.id)}
        onClick={() => onPick(option.id)}
        className={cn(
          !digits && ["min-h-8 px-2.5 py-1 pointer-coarse:px-3", LISTED],
          isRow && "flex w-full items-baseline py-2",
        )}
      >
        {isRow ? (
          <span className="min-w-0 flex-1">
            {option.name}
            {option.description && (
              <span
                className={cn(
                  "mt-0.5 block text-pretty font-[450] text-caption",
                  !pressed && "text-ink-2",
                )}
              >
                {option.description}
              </span>
            )}
          </span>
        ) : (
          option.name
        )}
      </ChoiceButton>
    );
  };
  // Those that stand alone are set apart, so that nobody tries to add them to another one.
  const apart = several ? options.filter((o) => o.alone) : [];
  const together = options.filter((o) => !apart.includes(o));
  return (
    <div className={cn("flex flex-wrap gap-1.5", !digits && "pointer-fine:@max-xs:gap-0")}>
      {together.map(button)}
      {apart.length > 0 && together.length > 0 && (
        <div className="flex w-full items-center gap-2.5 pt-1 text-caption text-ink-3">
          Alone
          <span aria-hidden className="h-px flex-1 bg-line" />
        </div>
      )}
      {apart.map(button)}
      {digits && <Meanings options={options} className="ml-auto" />}
    </div>
  );
}

/** Keeps what each option means in sight. Without it, that shows at the one somebody points at. */
function Meanings({ options, className }: { options: Option[]; className?: string }) {
  const [areShown, setMeant] = useMeant(options);
  if (!options.some((o) => o.description)) return null;
  return (
    <IconButton
      icon={BookOpenText}
      label={areShown ? "Names only" : "Show meanings"}
      size="sm"
      pressed={areShown}
      onClick={() => setMeant(!areShown)}
      className={className}
    />
  );
}

/**
 * Finds an option by the beginning of its name or a word of what it means. While it has the keys,
 * whatever somebody types goes into its field, without a click or a key before it.
 */
export function useFinding(options: Option[], onPick: (id: string) => void, active: boolean) {
  const field = useRef<HTMLInputElement>(null);
  const [words, setWords] = useState("");
  const [at, setAt] = useState(0);
  const typed = words.trim();
  const found = useMemo(
    () =>
      typed
        ? search(
            // Two letters are in every other description, so those find names only.
            options.map((o) => ({
              ...o,
              text: o.name,
              hint: typed.length > 2 ? (o.description ?? "") : "",
            })),
            typed,
          )
        : null,
    [options, typed],
  );
  const write = (text: string) => {
    setWords(text);
    setAt(0);
  };
  /** The keys are for the page again: undo, the next question, the next letter. */
  const leave = () => {
    write("");
    field.current?.blur();
  };
  const pick = (id: string) => {
    leave();
    onPick(id);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey) return;
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    const count = Math.min(found?.length ?? 0, SHOWN);
    if (step && count) setAt((at + step + count) % count);
    else if (event.key === "Enter") found?.[at] && pick(found[at].id);
    else if (event.key === "Escape") leave();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  // Before the tools of an editor, which appear once its picture is there.
  useShortcuts(
    [
      {
        keys: "/",
        label: "Find an answer, or type its name",
        group: "Questions",
        run: () => field.current?.focus(),
      },
      ...LETTERS.map((letter) => ({
        keys: letter,
        run: (event: globalThis.KeyboardEvent) => {
          write(event.key);
          field.current?.focus();
        },
      })),
    ],
    active,
    true,
  );
  return {
    field,
    words,
    write,
    found,
    shown: found?.slice(0, SHOWN) ?? [],
    at,
    setAt,
    pick,
    onKeyDown,
  };
}

function Many(props: ChoicesProps) {
  const { options, chosen, onPick, disabled, active = false, suggested, votes } = props;
  const remove = props.onRemove ?? onPick;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const isPointed = useRef(false);
  // A list that fits on a screen always shows what can be answered.
  const [open, setOpen] = useState(active || options.length <= IN_FULL);
  // It stays open from then on: what somebody is about to tap must not move away.
  if (active && !open) setOpen(true);
  const { field, words, write, found, shown, at, setAt, pick, onKeyDown } = useFinding(
    options,
    onPick,
    active && !disabled,
  );
  useEffect(() => {
    // Nothing moves under the mouse.
    if (isPointed.current) {
      isPointed.current = false;
      return;
    }
    // What is found starts below the field, which may be stuck above the end of the list.
    const own = field.current?.closest("[data-chosen]");
    if (!words || !own || !box.current) return;
    if (own.getBoundingClientRect().top - box.current.getBoundingClientRect().top > 8)
      bringIntoSight(box.current, "start");
    // The one that Enter chooses may still be too far down, in a low window or after the arrows.
    const choice = box.current.querySelector(`[id="${CSS.escape(`${id}-${at}`)}"]`);
    if (choice) bringIntoSight(choice);
  }, [words, field, at, id]);

  const names = options.filter((o) => chosen.includes(o.id));
  // One answer in a list that is all in sight is marked there.
  const inField = props.several || options.length > IN_FULL ? names : [];
  if (disabled) {
    if (votes) return <Given {...props} votes={votes} />;
    if (!names.length) return <p className="text-ink-3">No answer</p>;
    return (
      <div className="flex flex-wrap gap-1.5">
        {names.map((o) => (
          <Tooltip key={o.id} content={o.description}>
            <span className="rounded-sm bg-accent px-2.5 py-1 font-[540] text-on-accent">
              {o.name}
            </span>
          </Tooltip>
        ))}
      </div>
    );
  }
  return (
    <div ref={box}>
      {/* What was chosen stays in sight while somebody scrolls through the options. */}
      <div
        data-chosen
        className="sticky top-0 z-10 -mx-1 -my-1 flex items-center gap-1 rounded-[13px] bg-surface p-1 max-md:bg-raised"
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a click beside the words goes into the field */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the field itself has the keys */}
        <div
          onClick={() => field.current?.focus()}
          className="flex min-h-9 min-w-0 flex-1 cursor-text flex-wrap items-center gap-1 rounded-[11px] border border-line bg-field p-1 transition-[background-color,border-color] focus-within:border-accent focus-within:bg-surface focus-within:outline-3 focus-within:outline-accent/20 hover:border-line-2 pointer-coarse:min-h-11.5"
        >
          {inField.length === 0 && (
            <Search aria-hidden className="ml-2 size-4 shrink-0 text-ink-3" />
          )}
          {inField.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-label={`Take ${option.name} away`}
              onClick={(e) => {
                e.stopPropagation();
                remove(option.id);
              }}
              className={cn(
                "inline-flex h-7 min-w-0 items-center gap-1 rounded-[7px] pr-1.5 pl-2.5 font-[560] pointer-coarse:h-9",
                suggested ? "bg-accent-soft text-accent-ink" : "bg-accent text-on-accent",
              )}
            >
              <span className="truncate">{option.name}</span>
              <X aria-hidden className="size-3.5 shrink-0 opacity-70" />
            </button>
          ))}
          <input
            ref={field}
            role="combobox"
            aria-label={`Find an answer${props["aria-label"] ? ` to ${props["aria-label"]}` : ""}`}
            aria-expanded={!!found}
            aria-controls={`${id}-list`}
            aria-activedescendant={shown.length ? `${id}-${at}` : undefined}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={inField.length ? "" : "Find"}
            value={words}
            onFocus={() => setOpen(true)}
            onChange={(e) => write(e.target.value)}
            onKeyDown={(e) => {
              const last = inField.at(-1);
              if (e.key === "Backspace" && !words && last && !e.repeat) remove(last.id);
              else onKeyDown(e);
            }}
            className="h-7 min-w-4 flex-1 bg-transparent px-1.5 outline-none placeholder:text-ink-3 pointer-coarse:text-reading"
          />
        </div>
        <Meanings options={options} />
      </div>
      {found ? (
        <div id={`${id}-list`} role="listbox" data-in-page className="mt-2.5">
          {shown.map((option, i) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the field has the keys
            <div
              key={option.id}
              id={`${id}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={chosen.includes(option.id)}
              onPointerMove={(e) => {
                // A list that scrolls below a mouse at rest sends this too.
                if (i === at || !(e.movementX || e.movementY)) return;
                isPointed.current = true;
                setAt(i);
              }}
              onClick={() => pick(option.id)}
              className={cn(
                "flex cursor-pointer select-none scroll-mt-12 scroll-mb-2 items-center gap-2.5 rounded-sm px-2.5 py-1.5 pointer-coarse:min-h-11",
                i === at && "bg-pressed",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="font-[560]">{option.name}</span>
                {props.several && option.alone && (
                  <span className="text-caption text-ink-3"> · only by itself</span>
                )}
                <AlsoCalled name={option.name} typed={words} />
                {option.description && (
                  <span className="block text-pretty text-caption text-ink-2">
                    {option.description}
                  </span>
                )}
              </span>
              {chosen.includes(option.id) && (
                <Check className="size-4 shrink-0 text-accent-ink" aria-label="Chosen" />
              )}
              {i === at && (
                <span className="pointer-coarse:hidden">
                  <Kbd keys="enter" />
                </span>
              )}
            </div>
          ))}
          {!shown.length && (
            <p className="px-2.5 py-2 text-ink-3">
              Nothing is called “{words.trim()}” or means that.
            </p>
          )}
          {found.length > SHOWN && (
            <p className="num px-2.5 py-1.5 text-caption text-ink-3">
              {found.length - SHOWN} more. Type on to find them.
            </p>
          )}
        </div>
      ) : (
        <>
          {votes ? (
            <Given {...props} votes={votes} />
          ) : (
            !!props.likely?.length && <Likely {...props} likely={props.likely} />
          )}
          {open && (
            <div
              className={cn(
                "@container mt-2.5",
                options.length > IN_FULL && "max-h-[34rem] overflow-y-auto",
              )}
            >
              {!votes && !!props.likely?.length && (
                <p className="mb-1.5 text-caption text-ink-3">All others</p>
              )}
              <Buttons {...props} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** What the item probably has, on top of a list that nobody looks through, with a digit for each. */
function Likely({ options, chosen, onPick, active, likely }: ChoicesProps & { likely: string[] }) {
  const offered = likely.slice(0, LIKELY).flatMap((id) => options.find((o) => o.id === id) ?? []);
  useShortcuts(
    offered.map(({ id }, i) => ({ keys: String(i + 1), run: () => onPick(id) })),
    !!active,
    true,
  );
  return (
    <div className="mt-3">
      <p className="mb-1.5 text-caption text-ink-3">Perhaps here</p>
      <div className="flex flex-wrap gap-1.5">
        {offered.map((option, i) => (
          <ChoiceButton
            key={option.id}
            pressed={chosen.includes(option.id)}
            title={option.description}
            number={active === undefined ? undefined : i + 1}
            isWaiting={!active}
            onClick={() => onPick(option.id)}
            className="min-h-8 px-2.5 py-1 pointer-coarse:px-3"
          >
            {option.name}
          </ChoiceButton>
        ))}
      </div>
    </div>
  );
}

/** What people said, on top of a long list that would hide it, with a digit for each. */
function Given({
  options,
  chosen,
  onPick,
  disabled,
  active,
  votes,
}: ChoicesProps & { votes: Votes }) {
  const given = votes.given.flatMap((v) => {
    const option = options.find((o) => o.id === v.value);
    return option ? [{ ...v, option }] : [];
  });
  useShortcuts(
    given.slice(0, 9).map(({ option }, i) => ({
      keys: String(i + 1),
      run: () => onPick(option.id),
    })),
    !!active,
    true,
  );
  return (
    <ul aria-label="What people said" className="mt-2.5 space-y-0.5">
      {given.map(({ option, count, who, notes }, i) => {
        const pressed = chosen.includes(option.id);
        return (
          <li key={option.id}>
            <button
              type="button"
              aria-pressed={pressed}
              disabled={disabled}
              title={who.map((p) => p.name).join(", ")}
              onClick={() => onPick(option.id)}
              className="flex min-h-9 w-full items-center gap-2 rounded-sm px-2.5 py-1 text-left transition-colors enabled:hover:bg-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-ink pointer-coarse:min-h-11"
            >
              {active !== undefined && i < 9 && (
                <span
                  className={cn(
                    "num text-caption opacity-60 pointer-coarse:hidden",
                    !active && "invisible",
                  )}
                >
                  {i + 1}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-[560]">{option.name}</span>
                {notes.length > 0 && (
                  <span className="block text-pretty text-caption text-ink-2">
                    {notes.join(" · ")}
                  </span>
                )}
              </span>
              <span className="flex shrink-0 gap-0.5">
                {who.slice(0, 5).map((p) => (
                  <Avatar key={p.id} name={p.name} size="sm" isOnlyName={!p.has_account} />
                ))}
              </span>
              <span className="num w-5 shrink-0 text-right font-[640]">{count}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
