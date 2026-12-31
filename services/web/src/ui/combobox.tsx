/** Finding one or more things in a long list by typing: people, tags, classes, projects. */
import { Check, ChevronDown, Plus } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { otherWordFor } from "@/lib/otherWords";
import { Button } from "./button";
import { useFieldProps } from "./field";
import { Popover } from "./overlay";

export interface Option {
  value: string;
  /** What typing looks through. */
  text: string;
  /** What it means, on lines of its own. Typing looks through it after the texts. */
  hint?: string;
  /** How it looks, when that is more than its text. */
  label?: ReactNode;
  /** Shown at the right in gray, such as a count. */
  note?: ReactNode;
  /** Other words that people type for it, with commas between them. */
  also?: string;
  /** Only shown when somebody types it, because there are too many of its kind. */
  isHidden?: boolean;
  disabled?: boolean;
}

/**
 * Ranks options: the one with exactly this name comes first, then those that start with all that was
 * typed, then with its first word, then those that contain the words, then things that people also
 * call that, then those whose meaning or note has them.
 */
export function search<T extends Omit<Option, "value">>(options: T[], query: string): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return options.filter((option) => !option.isHidden);
  const whole = words.join(" ");
  return options
    .map((option) => {
      const text = option.text.toLowerCase();
      if (words.every((w) => text.includes(w))) {
        const starts = [text === whole, text.startsWith(whole), text.startsWith(words[0]!), true];
        return { option, rank: starts.indexOf(true) };
      }
      if (otherWordFor(text, whole)) return { option, rank: 4 };
      if (option.also?.split(", ").some((w) => w.startsWith(whole))) return { option, rank: 4 };
      const note = typeof option.note === "string" ? option.note : "";
      const all = `${text} ${option.hint ?? ""} ${note}`.toLowerCase();
      return { option, rank: words.every((w) => all.includes(w)) ? 5 : -1 };
    })
    .filter((x) => x.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map((x) => x.option);
}

/** Below a name that was found by another word for the same thing. */
export function AlsoCalled({ name, typed }: { name: string; typed: string }) {
  const word = otherWordFor(name, typed);
  return word && <span className="block text-caption text-ink-3">Also called {word}</span>;
}

const LIMIT = 200;

/** The search field and list alone, to put into a popover, a panel or a dialog. */
export function OptionList({
  options,
  chosen,
  onPick,
  onCreate,
  onQuery,
  prefersNew = false,
  placeholder = "Search",
  empty = "Nothing found",
  autoFocus = true,
  stays = false,
  className,
}: {
  options: Option[];
  chosen?: ReadonlySet<string>;
  onPick: (value: string) => void;
  /** Offers to add what was typed when nothing has exactly that name. */
  onCreate?: (text: string) => void;
  /** Hears what is typed, for a page that does something with all that is found. */
  onQuery?: (text: string) => void;
  /**
   * Offers that first when the best name only has it somewhere inside, so that "field" and Enter
   * does not become "baseball field". For names that land on many things at once.
   */
  prefersNew?: boolean;
  placeholder?: string;
  empty?: ReactNode;
  autoFocus?: boolean;
  /**
   * For choosing several: what was typed and what it found stay for another choice, and the next
   * letters replace it.
   */
  stays?: boolean;
  className?: string;
}) {
  const id = useId();
  const [query, setTyped] = useState("");
  const setQuery = (text: string) => {
    setTyped(text);
    onQuery?.(text);
  };
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const found = useMemo(() => search(options, query), [options, query]);
  const typed = query.trim();
  const canCreate =
    onCreate && typed && !options.some((o) => o.text.toLowerCase() === typed.toLowerCase());
  const shown = found.slice(0, LIMIT);
  const total = shown.length + (canCreate ? 1 : 0);
  const isInside = (shown[0]?.text.toLowerCase().indexOf(typed.toLowerCase()) ?? -1) > 0;
  const addAt = prefersNew && isInside ? 0 : shown.length;
  const first = canCreate && addAt === 0 ? 1 : 0; // where the names that were found begin

  // biome-ignore lint/correctness/useExhaustiveDependencies: the best match is active again after typing
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    // Scrolls only the list: a list that stands in a page must not move the page when it appears.
    const box = list.current;
    const row = box?.querySelector(`[data-index="${active}"]`)?.getBoundingClientRect();
    if (!box || !row) return;
    const { top, bottom } = box.getBoundingClientRect();
    if (row.top < top) box.scrollTop -= top - row.top + 4;
    else if (row.bottom > bottom) box.scrollTop += row.bottom - bottom + 4;
  }, [active]);

  function choose(index: number): void {
    const option = shown[index - first];
    if (canCreate && index === addAt) {
      onCreate(typed);
      setQuery("");
    } else if (option && !option.disabled) {
      onPick(option.value);
      const isTouch = window.matchMedia?.("(pointer: coarse)").matches;
      // On a phone the keyboard would come up again and hide the list.
      if (!stays || (isTouch && document.activeElement !== field.current)) return;
      field.current?.focus();
      field.current?.select();
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && total) {
      event.preventDefault();
      setActive((active + step + total) % total);
    } else if (event.key === "Enter" && total) {
      event.preventDefault();
      choose(active);
    }
  }

  const row = (index: number) =>
    cn(
      "flex min-h-9 w-full cursor-pointer select-none items-center gap-2.5 rounded-sm px-2.5 py-1.5 text-left text-small pointer-coarse:min-h-11",
      index === active && "bg-hover",
    );

  const add = canCreate && (
    <div
      id={`${id}-${addAt}`}
      role="option"
      tabIndex={-1}
      aria-selected={false}
      data-index={addAt}
      onPointerMove={() => setActive(addAt)}
      onClick={() => choose(addAt)}
      onKeyDown={onKeyDown}
      className={row(addAt)}
    >
      <Plus className="size-3.5 text-ink-3" aria-hidden />
      <span>
        Add <strong className="font-medium">{typed}</strong>
      </span>
    </div>
  );

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      <input
        ref={field}
        // biome-ignore lint/a11y/noAutofocus: the list opens because somebody wants to type
        autoFocus={autoFocus}
        onFocus={() => stays && field.current?.select()}
        role="combobox"
        aria-expanded
        aria-controls={`${id}-list`}
        aria-activedescendant={total ? `${id}-${active}` : undefined}
        aria-label={placeholder}
        placeholder={placeholder}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        className="h-11 shrink-0 border-b bg-transparent px-4 text-small outline-none placeholder:text-ink-3"
      />
      <div ref={list} id={`${id}-list`} role="listbox" className="min-h-0 overflow-auto p-1">
        {addAt === 0 && add}
        {shown.map((option, i) => (
          <div
            key={option.value}
            id={`${id}-${first + i}`}
            role="option"
            tabIndex={-1}
            data-index={first + i}
            aria-selected={chosen?.has(option.value) ?? false}
            aria-disabled={option.disabled}
            onPointerMove={() => setActive(first + i)}
            onMouseDown={(e) => stays && e.preventDefault()}
            onClick={() => choose(first + i)}
            onKeyDown={onKeyDown}
            className={cn(row(first + i), option.disabled && "cursor-default text-ink-4")}
          >
            {chosen && (
              <Check
                className={cn("size-3.5 shrink-0", !chosen.has(option.value) && "invisible")}
                aria-hidden
              />
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate">{option.label ?? option.text}</span>
              <AlsoCalled name={option.text} typed={query} />
              {option.hint && (
                <span className="line-clamp-2 text-caption text-ink-3">{option.hint}</span>
              )}
            </span>
            {option.note != null && (
              <span className="num text-caption text-ink-3">{option.note}</span>
            )}
          </div>
        ))}
        {addAt > 0 && add}
        {total === 0 && <p className="px-2 py-3 text-center text-ink-3 text-small">{empty}</p>}
        {found.length > LIMIT && (
          <p className="px-2 py-2 text-caption text-ink-3">
            Type to narrow down {found.length} results
          </p>
        )}
      </div>
    </div>
  );
}

const TRIGGER = cn(
  "inline-flex h-10 w-full min-w-0 items-center justify-between gap-2 rounded-[11px] border border-line bg-field px-3.5 text-left text-body transition-[background-color,border-color] hover:border-line-2 pointer-coarse:h-11.5",
  "focus-visible:border-accent focus-visible:bg-surface focus-visible:outline-3 focus-visible:outline-accent/20 focus-visible:outline-offset-0 disabled:opacity-45",
);

/** A Select for long lists. */
export function Combobox({
  value,
  onChange,
  options,
  placeholder = "Choose…",
  searchPlaceholder,
  disabled,
  className,
  "aria-label": ariaLabel,
  onCreate,
  ...list
}: {
  value: string | null | undefined;
  onChange: (value: string) => void;
  options: Option[];
  placeholder?: string;
  /** Says what to type, where that is not only to search. */
  searchPlaceholder?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  empty?: ReactNode;
  onCreate?: (text: string) => void;
}) {
  const field = useFieldProps();
  const [open, setOpen] = useState(false);
  const chosen = options.find((o) => o.value === value);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      className="flex w-(--radix-popover-trigger-width) min-w-60 flex-col p-0"
      trigger={
        <button
          {...field}
          type="button"
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn(TRIGGER, className)}
        >
          <span className={cn("min-w-0 truncate", !chosen && "text-ink-3")}>
            {chosen ? (chosen.label ?? chosen.text) : placeholder}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-ink-3" aria-hidden />
        </button>
      }
    >
      <OptionList
        {...list}
        placeholder={searchPlaceholder}
        className="max-h-80"
        options={options}
        chosen={new Set(value ? [value] : [])}
        onCreate={
          onCreate &&
          ((text) => {
            onCreate(text);
            setOpen(false);
          })
        }
        onPick={(v) => {
          onChange(v);
          setOpen(false);
        }}
      />
    </Popover>
  );
}

/** Several choices from a long list. The button names them, and counts those it has no room for. */
export function MultiCombobox({
  value,
  onChange,
  options,
  placeholder = "Any",
  className,
  "aria-label": ariaLabel,
  all,
  ...list
}: {
  value: string[];
  onChange: (value: string[]) => void;
  options: Option[];
  placeholder?: string;
  /** What to say while every option is chosen. Then one button takes all away, or adds all. */
  all?: string;
  className?: string;
  "aria-label"?: string;
  empty?: ReactNode;
  onCreate?: (text: string) => void;
  prefersNew?: boolean;
}) {
  const field = useFieldProps();
  const isAll = !!all && options.every((o) => value.includes(o.value));
  const names = isAll ? [all] : options.filter((o) => value.includes(o.value)).map((o) => o.text);
  return (
    <Popover
      className="flex w-(--radix-popover-trigger-width) min-w-60 flex-col p-0"
      trigger={
        <button {...field} type="button" aria-label={ariaLabel} className={cn(TRIGGER, className)}>
          <span className={cn("min-w-0 flex-1 truncate", !names.length && "text-ink-3")}>
            {names.join(", ") || placeholder}
          </span>
          {names.length > 1 && (
            <span className="num shrink-0 text-ink-3 text-small">{names.length}</span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-ink-3" aria-hidden />
        </button>
      }
    >
      <OptionList
        {...list}
        stays
        className="max-h-80"
        options={options}
        chosen={new Set(value)}
        onPick={(v) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])}
      />
      {all && (
        <div className="border-t p-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="w-full"
            onClick={() => onChange(isAll ? [] : options.map((o) => o.value))}
          >
            {isAll ? "Untick all" : "Tick all"}
          </Button>
        </div>
      )}
    </Popover>
  );
}
