import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { isMac } from "@/lib/shortcuts";
import { Kbd } from "@/ui";
import { useSession } from "../context";
import { isFromRight } from "./draw";
import { piecesOf, type Segment } from "./segments";
import { useTape } from "./useTape";
import { isUnsure, type Placed, spokenAt } from "./words";

/** Where in a text the focus goes; until is set when a word is chosen, to type over it. */
export type Caret = { caret: number; until?: number };

const TEXT =
  "whitespace-pre-wrap break-words px-1.5 py-1 text-reading leading-6 [overflow-wrap:anywhere] pointer-coarse:py-1.5";

const NO_WORDS: readonly Placed[] = [];

/** A text that is always open to be typed in, as high as its lines. */
export function Area({
  segment,
  value,
  words = NO_WORDS,
  sounding = false,
  caret,
  readOnly,
  faint,
  small,
  isCell,
  field: name,
  label,
  placeholder,
  onChange,
  onFocus,
  onBlur,
  onEnter,
}: {
  segment: Segment;
  value: string;
  /** When its words are said, to show which one is heard and which a model was unsure of. */
  words?: readonly Placed[];
  sounding?: boolean;
  caret?: Caret | null;
  readOnly: boolean;
  faint: boolean;
  small?: boolean;
  /** One word of a sentence, as wide as its text. The arrow keys lead to those beside it. */
  isCell?: boolean;
  /** The attribute that is written here, when it is not what is said. */
  field?: string;
  label: string;
  placeholder: string;
  onChange: (text: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onEnter: (area: HTMLTextAreaElement) => void;
}) {
  const tape = useTape();
  const session = useSession();
  const field = useRef<HTMLTextAreaElement>(null);
  const [typed, setTyped] = useState<{ tag: string; at: number } | null>(null);
  const [mark, setMark] = useState(0);
  const offered = typed
    ? tape.tags.filter(
        (t) => typed.tag === "[" || t.toLowerCase().startsWith(typed.tag.toLowerCase()),
      )
    : [];
  useLayoutEffect(() => {
    if (!caret || !field.current) return;
    field.current.focus({ preventScroll: true });
    field.current.setSelectionRange(caret.caret, caret.until ?? caret.caret);
  }, [caret]);

  const copy = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!sounding || !words.length) return;
    let shown: Element | null = null;
    const show = (next: Element | null) => {
      if (next === shown) return;
      shown?.removeAttribute("data-heard");
      next?.setAttribute("data-heard", "");
      shown = next;
    };
    const forget = tape.onFrame((now) => {
      const heard = tape.player.playing ? spokenAt(words, now) : undefined;
      show(heard ? (copy.current?.querySelector(`[data-word="${heard.index}"]`) ?? null) : null);
    });
    return () => {
      forget();
      show(null);
    };
  }, [tape, sounding, words]);

  /** What is typed after "[" or "(", when the project has tags that begin like that. */
  const look = (area: HTMLTextAreaElement) => {
    const at = area.selectionEnd;
    const tag = /[[(][^\])]*$/.exec(area.value.slice(0, at))?.[0];
    setTyped(tag && !readOnly ? { tag, at: at - tag.length } : null);
    setMark(0);
  };
  const insert = (tag: string) => {
    const area = field.current!;
    const { at, tag: begun } = typed!;
    area.focus();
    area.setSelectionRange(at, at + begun.length);
    // Typed by the browser, so that its own way to take things back knows it.
    document.execCommand("insertText", false, tag);
    setTyped(null);
  };

  const keys = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const area = event.currentTarget;
    const { selectionStart: start, selectionEnd: end } = area;
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    const undo = (isMac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === "z";
    const across = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (plain && offered.length && (event.key === "Enter" || event.key === "Tab"))
      insert(offered[mark]!);
    else if (plain && offered.length && event.key === "Escape") setTyped(null);
    else if (plain && offered.length > 1 && across)
      setMark((mark + across + offered.length) % offered.length);
    else if (plain && event.key === "Enter") onEnter(area);
    else if (plain && event.key === "Escape") {
      area.blur();
      session.select([]);
    } else if (plain && across && caret?.until && start === caret.caret && end === caret.until)
      // The word that was heard is chosen, and it was the one before or after.
      tape.otherWord(
        segment,
        { start, end },
        area.matches(":dir(rtl)") ? (-across as 1 | -1) : (across as 1 | -1),
      );
    else if (plain && event.key === "ArrowUp" && start === end && !start) tape.go(-1);
    else if (plain && event.key === "ArrowDown" && start === end && end === area.value.length)
      tape.go(1);
    else if (
      plain &&
      isCell &&
      !name &&
      across &&
      start === end &&
      start === (across < 0 ? 0 : area.value.length)
    )
      tape.go(across as 1 | -1);
    else if (undo && event.shiftKey) session.redo();
    else if (undo) session.undo();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    // The invisible copy gives the field the height of its text, and marks words in it.
    <div className="relative rounded-sm hover:bg-hover has-[textarea:focus]:bg-surface has-[textarea:focus]:ring-[1.5px] has-[textarea:focus]:ring-accent">
      <div
        ref={copy}
        aria-hidden
        dir={isFromRight(value) ? "rtl" : "auto"}
        className={cn(
          TEXT,
          "min-h-8 text-transparent",
          small && "text-body leading-5.5",
          // A field of a phone has at least this size, or it would zoom in.
          "pointer-coarse:text-[1rem]",
          isCell && "min-h-7 min-w-7 py-0.5 text-center",
        )}
      >
        {isCell && !value && <span>{placeholder}</span>}
        {piecesOf(value, tape.tags, words).map(({ text, at, isUnknown, word }) =>
          isUnknown || word ? (
            <span
              key={at}
              data-unknown-tag={isUnknown ? text : undefined}
              data-word={word?.index}
              data-unsure={(word && isUnsure(word.word)) || undefined}
              className={cn(
                "rounded-xs data-heard:bg-accent-soft data-heard:shadow-[0_0_0_2px_var(--accent-soft)]",
                "data-unsure:underline data-unsure:decoration-[1.5px] data-unsure:decoration-dotted data-unsure:decoration-warn data-unsure:underline-offset-4",
                isUnknown &&
                  "underline decoration-[1.5px] decoration-need decoration-wavy underline-offset-3",
              )}
            >
              {text}
            </span>
          ) : (
            text
          ),
        )}{" "}
      </div>
      <textarea
        ref={field}
        rows={1}
        dir={isFromRight(value) ? "rtl" : "auto"}
        data-segment={segment.id}
        data-field={name}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        readOnly={readOnly}
        onClick={(event) => {
          const { selectionStart: start, selectionEnd: end } = event.currentTarget;
          // A click on a word goes there. One that selects text, or comes while it plays, does not.
          if (start === end && !tape.player.playing) tape.goToWord(words, start);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          if (tape.tags.length) look(event.target);
        }}
        onFocus={() => {
          onFocus?.();
          if (session.state.selected.size !== 1 || !session.state.selected.has(segment.id))
            session.select([segment.id]);
          const { now, playing } = tape.player;
          if (!playing && (now < segment.start || now >= segment.end)) tape.seek(segment.start);
        }}
        onBlur={() => {
          setTyped(null);
          onBlur?.();
        }}
        onKeyDown={keys}
        className={cn(
          TEXT,
          "absolute inset-0 size-full resize-none overflow-hidden bg-transparent outline-none",
          // The name of an attribute would stand below every word, so only the row in use has it.
          name &&
            "placeholder:text-transparent group-focus-within/row:placeholder:text-ink-4 group-hover/row:placeholder:text-ink-4 group-data-active/row:placeholder:text-ink-4",
          !name && "placeholder:text-ink-4",
          faint && "text-ink-2",
          small && "text-body leading-5.5",
          isCell && "overflow-visible py-0.5 text-center",
        )}
      />
      {offered.length > 0 && (
        <div
          role="listbox"
          aria-label="Tags of this project"
          className="absolute top-full left-0 z-20 mt-1 flex max-w-full flex-wrap gap-1 rounded-md bg-raised p-1 shadow-pop"
        >
          {offered.map((tag, i) => (
            <button
              key={tag}
              type="button"
              role="option"
              aria-selected={i === mark}
              tabIndex={-1}
              // The text keeps the focus.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insert(tag)}
              className="flex h-8 items-center gap-1.5 rounded-sm px-2.5 font-[540] text-small hover:bg-hover aria-selected:bg-accent-soft aria-selected:text-accent-ink pointer-coarse:h-11"
            >
              {tag}
              {i === mark && (
                <span className="pointer-coarse:hidden">
                  <Kbd keys="enter" />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
